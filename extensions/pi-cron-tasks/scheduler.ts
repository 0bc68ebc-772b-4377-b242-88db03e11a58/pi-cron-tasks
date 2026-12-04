import { randomBytes } from "node:crypto";
import * as path from "node:path";
import { readPromptFile } from "./prompt-source.ts";
import { computeNextRunAt, type ParseResult, parseSchedule, type ScheduleSpec } from "./schedule.ts";
import type { TaskStore } from "./store.ts";
import {
	asTaskId,
	type CronRunEntryData,
	type RunTrigger,
	type ScheduledTask,
	type TaskId,
	type TaskRunDefaults,
	type TaskRunner,
	type TaskRuntimeState,
	type TaskSnapshot,
	type ThinkingLevel,
} from "./types.ts";

const MAX_TIMEOUT_SLICE_MS = 2_000_000_000;

export interface AddTaskInput {
	name?: string;
	schedule: string;
	prompt?: string;
	promptFile?: string;
	oneShot?: boolean;
	cwd?: string;
	model?: string;
	thinkingLevel?: ThinkingLevel;
	tools?: string[];
	timeoutMs?: number;
}

export interface SchedulerCallbacks {
	getDefaults: () => TaskRunDefaults;
	onStateChange: (snapshots: TaskSnapshot[]) => void;
	onRunComplete: (entry: CronRunEntryData) => void;
	onSkipOverlap?: (task: ScheduledTask) => void;
	onPersistError?: (error: Error) => void;
}

export interface SchedulerOptions {
	store: TaskStore;
	runner: TaskRunner;
	callbacks: SchedulerCallbacks;
	now?: () => number;
}

type SchedulerPhase = "idle" | "running" | "stopped";

function deriveDefaultName(
	prompt: string | undefined,
	promptFile: string | undefined,
	existingNames: ReadonlySet<string>,
): string {
	const fromFile = promptFile ? path.basename(promptFile, path.extname(promptFile)).trim() : "";
	const fromPrompt = prompt ? prompt.trim().replace(/\s+/g, " ").slice(0, 28).trim() : "";
	const base = fromFile || fromPrompt || "task";
	if (!existingNames.has(base.toLowerCase())) return base;
	for (let suffix = 2; suffix < 1000; suffix++) {
		const candidate = `${base} #${suffix}`;
		if (!existingNames.has(candidate.toLowerCase())) return candidate;
	}
	return `${base}-${randomBytes(2).toString("hex")}`;
}

export class CronScheduler {
	private readonly store: TaskStore;
	private readonly runner: TaskRunner;
	private readonly callbacks: SchedulerCallbacks;
	private readonly now: () => number;

	private phase: SchedulerPhase = "idle";
	private readonly tasks = new Map<TaskId, ScheduledTask>();
	private readonly specs = new Map<TaskId, ScheduleSpec>();
	private readonly runtimeStates = new Map<TaskId, TaskRuntimeState>();
	private readonly timers = new Map<TaskId, ReturnType<typeof setTimeout>>();
	private readonly controllers = new Map<TaskId, AbortController>();

	constructor(options: SchedulerOptions) {
		this.store = options.store;
		this.runner = options.runner;
		this.callbacks = options.callbacks;
		this.now = options.now ?? (() => Date.now());
	}

	start(initialTasks: readonly ScheduledTask[]): void {
		if (this.phase === "running") return;
		this.phase = "running";
		this.tasks.clear();
		this.specs.clear();
		this.runtimeStates.clear();

		for (const task of initialTasks) {
			const parsed = parseSchedule(task.schedule);
			if (!parsed.ok) continue;
			this.tasks.set(task.id, { ...task });
			this.specs.set(task.id, parsed.value);
			if (task.enabled) {
				this.scheduleNext(task.id, this.now());
			} else {
				this.runtimeStates.set(task.id, { phase: "disabled" });
			}
		}

		this.emitState();
	}

	stop(): void {
		if (this.phase === "stopped") return;
		this.phase = "stopped";

		for (const timer of this.timers.values()) {
			clearTimeout(timer);
		}
		this.timers.clear();

		for (const controller of this.controllers.values()) {
			controller.abort();
		}
		this.controllers.clear();

		for (const taskId of this.tasks.keys()) {
			this.runtimeStates.set(taskId, { phase: "stopped" });
		}

		this.emitState();
	}

	getSnapshots(): TaskSnapshot[] {
		const snapshots: TaskSnapshot[] = [];
		for (const task of this.tasks.values()) {
			const runtime = this.runtimeStates.get(task.id) ?? { phase: "disabled" };
			snapshots.push({
				task: { ...task, tools: task.tools ? [...task.tools] : undefined },
				runtime: { ...runtime },
			});
		}
		return snapshots;
	}

	findTask(target: string): ParseResult<ScheduledTask> {
		const query = target.trim();
		if (!query) {
			return { ok: false, error: "Task id or name cannot be empty." };
		}

		const exactById = this.tasks.get(asTaskId(query));
		if (exactById) {
			return { ok: true, value: exactById };
		}

		const lower = query.toLowerCase();
		const exactByName = Array.from(this.tasks.values()).filter((task) => task.name.toLowerCase() === lower);
		if (exactByName.length === 1) {
			return { ok: true, value: exactByName[0] };
		}

		const prefixMatches = Array.from(this.tasks.values()).filter(
			(task) => task.id.toLowerCase().startsWith(lower) || task.name.toLowerCase().startsWith(lower),
		);
		if (prefixMatches.length === 1) {
			return { ok: true, value: prefixMatches[0] };
		}
		if (prefixMatches.length > 1) {
			const names = prefixMatches.map((task) => `${task.name} (${task.id})`).join(", ");
			return { ok: false, error: `Ambiguous task "${target}". Matches: ${names}.` };
		}

		return { ok: false, error: `Task "${target}" not found.` };
	}

	async addTask(input: AddTaskInput): Promise<ParseResult<ScheduledTask>> {
		const parsed = parseSchedule(input.schedule);
		if (!parsed.ok) return parsed;

		const prompt = input.prompt?.trim() || undefined;
		const promptFile = input.promptFile?.trim() || undefined;
		if (!prompt && !promptFile) {
			return { ok: false, error: "Provide a task prompt or promptFile." };
		}

		if (promptFile) {
			const validatedFile = await readPromptFile(promptFile, this.callbacks.getDefaults().cwd);
			if (!validatedFile.ok) return validatedFile;
		}

		const existingNames = new Set(Array.from(this.tasks.values()).map((task) => task.name.toLowerCase()));
		const name = input.name?.trim() || deriveDefaultName(prompt, promptFile, existingNames);

		let id = asTaskId(randomBytes(3).toString("hex"));
		while (this.tasks.has(id)) {
			id = asTaskId(randomBytes(3).toString("hex"));
		}

		const task: ScheduledTask = {
			id,
			name,
			schedule: input.schedule.trim(),
			enabled: true,
			oneShot: Boolean(input.oneShot),
			createdAt: new Date(this.now()).toISOString(),
			runCount: 0,
		};
		if (prompt) task.prompt = prompt;
		if (promptFile) task.promptFile = promptFile;
		if (input.cwd) task.cwd = input.cwd;
		if (input.model) task.model = input.model;
		if (input.thinkingLevel) task.thinkingLevel = input.thinkingLevel;
		if (input.tools && input.tools.length > 0) task.tools = [...input.tools];
		if (input.timeoutMs !== undefined) task.timeoutMs = input.timeoutMs;

		this.tasks.set(id, task);
		this.specs.set(id, parsed.value);

		if (this.phase === "running") {
			this.scheduleNext(id, this.now());
		} else {
			this.runtimeStates.set(id, { phase: "disabled" });
		}

		await this.persist();
		this.emitState();
		return { ok: true, value: { ...task } };
	}

	async pauseTask(target: string): Promise<ParseResult<ScheduledTask>> {
		const found = this.findTask(target);
		if (!found.ok) return found;
		const task = found.value;

		this.clearTimer(task.id);
		task.enabled = false;
		const currentRuntime = this.runtimeStates.get(task.id);
		if (currentRuntime?.phase !== "running") {
			this.runtimeStates.set(task.id, { phase: "disabled" });
		}

		await this.persist();
		this.emitState();
		return { ok: true, value: { ...task } };
	}

	async resumeTask(target: string): Promise<ParseResult<ScheduledTask>> {
		const found = this.findTask(target);
		if (!found.ok) return found;
		const task = found.value;

		task.enabled = true;
		const currentRuntime = this.runtimeStates.get(task.id);
		if (this.phase === "running" && currentRuntime?.phase !== "running") {
			this.scheduleNext(task.id, this.now());
		}

		await this.persist();
		this.emitState();
		return { ok: true, value: { ...task } };
	}

	async removeTask(target: string): Promise<ParseResult<ScheduledTask>> {
		const found = this.findTask(target);
		if (!found.ok) return found;
		const task = found.value;

		this.clearTimer(task.id);
		const controller = this.controllers.get(task.id);
		if (controller) {
			controller.abort();
			this.controllers.delete(task.id);
		}

		this.tasks.delete(task.id);
		this.specs.delete(task.id);
		this.runtimeStates.delete(task.id);

		await this.persist();
		this.emitState();
		return { ok: true, value: { ...task } };
	}

	stopRunning(target: string): ParseResult<number> {
		if (target.trim().toLowerCase() === "all") {
			let aborted = 0;
			for (const controller of this.controllers.values()) {
				controller.abort();
				aborted += 1;
			}
			return { ok: true, value: aborted };
		}

		const found = this.findTask(target);
		if (!found.ok) return found;
		const controller = this.controllers.get(found.value.id);
		if (!controller) {
			return { ok: false, error: `Task "${found.value.name}" is not currently running.` };
		}
		controller.abort();
		return { ok: true, value: 1 };
	}

	triggerNow(target: string): ParseResult<Promise<CronRunEntryData>> {
		if (this.phase === "stopped") {
			return { ok: false, error: "Scheduler is stopped." };
		}

		const found = this.findTask(target);
		if (!found.ok) return found;
		const task = found.value;

		const runtime = this.runtimeStates.get(task.id);
		if (runtime?.phase === "running") {
			return { ok: false, error: `Task "${task.name}" is already running.` };
		}

		return { ok: true, value: this.executeTask(task.id, "manual") };
	}

	private clearTimer(taskId: TaskId): void {
		const timer = this.timers.get(taskId);
		if (timer) {
			clearTimeout(timer);
			this.timers.delete(taskId);
		}
	}

	private scheduleNext(taskId: TaskId, afterMs: number): void {
		this.clearTimer(taskId);
		if (this.phase !== "running") return;

		const task = this.tasks.get(taskId);
		const spec = this.specs.get(taskId);
		if (!task || !spec || !task.enabled) {
			this.runtimeStates.set(taskId, { phase: "disabled" });
			return;
		}

		const nextRunAt = computeNextRunAt(spec, afterMs);
		if (nextRunAt === null) {
			task.enabled = false;
			this.runtimeStates.set(taskId, { phase: "disabled" });
			void this.persistSafe();
			return;
		}

		this.runtimeStates.set(taskId, { phase: "scheduled", nextRunAt });
		this.armTimerSlice(taskId, nextRunAt);
	}

	private armTimerSlice(taskId: TaskId, targetMs: number): void {
		this.clearTimer(taskId);
		if (this.phase !== "running") return;

		const remaining = targetMs - this.now();
		const delay = Math.max(0, Math.min(remaining, MAX_TIMEOUT_SLICE_MS));

		const timer = setTimeout(() => {
			this.timers.delete(taskId);
			if (this.phase !== "running") return;

			const task = this.tasks.get(taskId);
			if (!task || !task.enabled) return;

			const currentNow = this.now();
			if (currentNow + 50 < targetMs) {
				this.armTimerSlice(taskId, targetMs);
				return;
			}

			const currentRuntime = this.runtimeStates.get(taskId);
			if (currentRuntime?.phase === "running") {
				this.callbacks.onSkipOverlap?.({ ...task });
				const spec = this.specs.get(taskId);
				if (spec) {
					const following = computeNextRunAt(spec, currentNow);
					if (following !== null) {
						this.armTimerSlice(taskId, following);
					}
				}
				return;
			}

			void this.executeTask(taskId, "schedule");
		}, delay);

		timer.unref();
		this.timers.set(taskId, timer);
	}

	private async executeTask(taskId: TaskId, trigger: RunTrigger): Promise<CronRunEntryData> {
		const task = this.tasks.get(taskId)!;
		const runId = randomBytes(4).toString("hex");
		const startedAt = this.now();
		const controller = new AbortController();
		const snapshotTask: ScheduledTask = { ...task, tools: task.tools ? [...task.tools] : undefined };

		this.controllers.set(taskId, controller);
		this.runtimeStates.set(taskId, {
			phase: "running",
			runId,
			startedAt,
			trigger,
			progress: {
				turn: 0,
				phase: "starting",
				steps: [],
			},
		});
		this.emitState();

		let entry: CronRunEntryData;
		try {
			entry = await this.runner({
				runId,
				task: snapshotTask,
				trigger,
				defaults: this.callbacks.getDefaults(),
				signal: controller.signal,
				onProgress: (progress) => {
					const runtime = this.runtimeStates.get(taskId);
					if (runtime?.phase === "running" && runtime.runId === runId) {
						this.runtimeStates.set(taskId, { ...runtime, progress });
						this.emitState();
					}
				},
			});
		} catch (error) {
			const finishedMs = this.now();
			const message = error instanceof Error ? error.message : String(error);
			entry = {
				runId,
				taskId: snapshotTask.id,
				taskName: snapshotTask.name,
				schedule: snapshotTask.schedule,
				prompt: snapshotTask.prompt ?? "",
				promptFile: snapshotTask.promptFile,
				trigger,
				status: controller.signal.aborted ? "aborted" : "failed",
				startedAt: new Date(startedAt).toISOString(),
				finishedAt: new Date(finishedMs).toISOString(),
				durationMs: Math.max(0, finishedMs - startedAt),
				output: "",
				errorMessage: message,
				steps: [],
				turns: 0,
			};
		} finally {
			if (this.controllers.get(taskId) === controller) {
				this.controllers.delete(taskId);
			}
		}

		const liveTask = this.tasks.get(taskId);
		if (liveTask) {
			liveTask.lastRunAt = entry.finishedAt;
			liveTask.lastStatus = entry.status;
			liveTask.runCount += 1;
			if (liveTask.oneShot && trigger === "schedule") {
				liveTask.enabled = false;
			}
			await this.persistSafe();
		}

		if (this.phase === "running" && liveTask) {
			if (liveTask.enabled) {
				this.scheduleNext(taskId, this.now());
			} else {
				this.runtimeStates.set(taskId, { phase: "disabled" });
			}
		} else if (liveTask) {
			this.runtimeStates.set(taskId, { phase: "stopped" });
		}

		this.emitState();
		if (this.phase !== "stopped") {
			this.callbacks.onRunComplete(entry);
		}
		return entry;
	}

	private async persist(): Promise<void> {
		await this.store.save(Array.from(this.tasks.values()));
	}

	private async persistSafe(): Promise<void> {
		try {
			await this.persist();
		} catch (error) {
			this.callbacks.onPersistError?.(error instanceof Error ? error : new Error(String(error)));
		}
	}

	private emitState(): void {
		this.callbacks.onStateChange(this.getSnapshots());
	}
}
