import { randomUUID } from "node:crypto";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { parseSchedule } from "./schedule.ts";
import {
	asTaskId,
	type RunStatus,
	type ScheduledTask,
	THINKING_LEVELS,
	type ThinkingLevel,
} from "./types.ts";

const STORE_VERSION = 1;

interface PersistedStoreFile {
	version: number;
	tasks: ScheduledTask[];
}

export interface StoreLoadResult {
	tasks: ScheduledTask[];
	warnings: string[];
}

const VALID_RUN_STATUSES: ReadonlySet<string> = new Set<RunStatus>(["completed", "failed", "aborted", "timeout"]);
const VALID_THINKING_LEVELS: ReadonlySet<string> = new Set<ThinkingLevel>(THINKING_LEVELS);

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseTaskRecord(raw: unknown, index: number): { task?: ScheduledTask; warning?: string } {
	if (!isRecord(raw)) {
		return { warning: `Task entry #${index + 1} is not an object and was skipped.` };
	}

	const id = typeof raw.id === "string" && raw.id.trim() ? raw.id.trim() : null;
	const name = typeof raw.name === "string" && raw.name.trim() ? raw.name.trim() : null;
	const schedule = typeof raw.schedule === "string" && raw.schedule.trim() ? raw.schedule.trim() : null;
	const prompt = typeof raw.prompt === "string" && raw.prompt.trim() ? raw.prompt.trim() : undefined;
	const promptFile = typeof raw.promptFile === "string" && raw.promptFile.trim() ? raw.promptFile.trim() : undefined;

	if (!id || !name || !schedule || (!prompt && !promptFile)) {
		return {
			warning: `Task entry #${index + 1} is missing required fields (id, name, schedule, and prompt or promptFile).`,
		};
	}

	const parsedSchedule = parseSchedule(schedule);
	if (!parsedSchedule.ok) {
		return { warning: `Task "${name}" (${id}) has invalid schedule "${schedule}": ${parsedSchedule.error}` };
	}

	const tools = Array.isArray(raw.tools)
		? raw.tools.filter((item): item is string => typeof item === "string" && item.trim().length > 0)
		: undefined;

	const thinkingLevel =
		typeof raw.thinkingLevel === "string" && VALID_THINKING_LEVELS.has(raw.thinkingLevel)
			? (raw.thinkingLevel as ThinkingLevel)
			: undefined;

	const lastStatus =
		typeof raw.lastStatus === "string" && VALID_RUN_STATUSES.has(raw.lastStatus)
			? (raw.lastStatus as RunStatus)
			: undefined;

	const timeoutMs =
		typeof raw.timeoutMs === "number" && Number.isFinite(raw.timeoutMs) && raw.timeoutMs >= 1_000
			? Math.floor(raw.timeoutMs)
			: undefined;

	const runCount =
		typeof raw.runCount === "number" && Number.isSafeInteger(raw.runCount) && raw.runCount >= 0 ? raw.runCount : 0;

	const task: ScheduledTask = {
		id: asTaskId(id),
		name,
		schedule,
		enabled: typeof raw.enabled === "boolean" ? raw.enabled : true,
		oneShot: typeof raw.oneShot === "boolean" ? raw.oneShot : false,
		createdAt: typeof raw.createdAt === "string" && raw.createdAt ? raw.createdAt : new Date().toISOString(),
		runCount,
	};

	if (prompt) task.prompt = prompt;
	if (promptFile) task.promptFile = promptFile;
	if (typeof raw.cwd === "string" && raw.cwd.trim()) task.cwd = raw.cwd.trim();
	if (typeof raw.model === "string" && raw.model.trim()) task.model = raw.model.trim();
	if (thinkingLevel) task.thinkingLevel = thinkingLevel;
	if (tools && tools.length > 0) task.tools = tools;
	if (timeoutMs !== undefined) task.timeoutMs = timeoutMs;
	if (typeof raw.lastRunAt === "string" && raw.lastRunAt) task.lastRunAt = raw.lastRunAt;
	if (lastStatus) task.lastStatus = lastStatus;

	return { task };
}

export class TaskStore {
	readonly filePath: string;
	private writeChain: Promise<void> = Promise.resolve();

	constructor(filePath: string) {
		this.filePath = filePath;
	}

	async exists(): Promise<boolean> {
		try {
			await fs.access(this.filePath);
			return true;
		} catch {
			return false;
		}
	}

	async load(): Promise<StoreLoadResult> {
		let content: string;
		try {
			content = await fs.readFile(this.filePath, "utf-8");
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") {
				return { tasks: [], warnings: [] };
			}
			const message = error instanceof Error ? error.message : String(error);
			return { tasks: [], warnings: [`Failed to read ${this.filePath}: ${message}`] };
		}

		let parsed: unknown;
		try {
			parsed = JSON.parse(content);
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			return { tasks: [], warnings: [`Malformed JSON in ${this.filePath}: ${message}`] };
		}

		const rawTasks = Array.isArray(parsed)
			? parsed
			: isRecord(parsed) && Array.isArray(parsed.tasks)
				? parsed.tasks
				: null;

		if (!rawTasks) {
			return { tasks: [], warnings: [`Unexpected format in ${this.filePath}: expected { tasks: [...] }.`] };
		}

		const tasks: ScheduledTask[] = [];
		const warnings: string[] = [];
		const seenIds = new Set<string>();

		for (let index = 0; index < rawTasks.length; index++) {
			const result = parseTaskRecord(rawTasks[index], index);
			if (result.warning) {
				warnings.push(result.warning);
				continue;
			}
			if (result.task) {
				if (seenIds.has(result.task.id)) {
					warnings.push(`Duplicate task id "${result.task.id}" was skipped.`);
					continue;
				}
				seenIds.add(result.task.id);
				tasks.push(result.task);
			}
		}

		return { tasks, warnings };
	}

	save(tasks: readonly ScheduledTask[]): Promise<void> {
		const snapshot: PersistedStoreFile = {
			version: STORE_VERSION,
			tasks: tasks.map((task) => ({ ...task, tools: task.tools ? [...task.tools] : undefined })),
		};
		const serialized = `${JSON.stringify(snapshot, null, 2)}\n`;

		const operation = this.writeChain.then(async () => {
			await fs.mkdir(path.dirname(this.filePath), { recursive: true });
			const tempPath = `${this.filePath}.tmp.${process.pid}.${randomUUID()}`;
			try {
				await fs.writeFile(tempPath, serialized, "utf-8");
				await fs.rename(tempPath, this.filePath);
			} catch (error) {
				await fs.unlink(tempPath).catch(() => {});
				throw error;
			}
		});

		this.writeChain = operation.catch(() => {});
		return operation;
	}
}
