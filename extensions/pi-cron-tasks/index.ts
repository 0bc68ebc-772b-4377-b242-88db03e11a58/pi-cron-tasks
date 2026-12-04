import * as path from "node:path";
import {
	CONFIG_DIR_NAME,
	type ExtensionAPI,
	type ExtensionCommandContext,
	type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import type { AutocompleteItem } from "@earendil-works/pi-tui";
import { CRON_USAGE_TEXT, parseCronCommand } from "./command-parser.ts";
import { formatCronStatusLine, formatLiveWidgetLines, formatTaskListText } from "./format.ts";
import { readPromptFile } from "./prompt-source.ts";
import { renderCronRunEntry } from "./renderer.ts";
import { runIsolatedPiTask } from "./runner.ts";
import { formatCountdown, parseSchedule } from "./schedule.ts";
import { CronScheduler } from "./scheduler.ts";
import { TaskStore } from "./store.ts";
import {
	CRON_RUN_ENTRY_TYPE,
	CRON_WORKER_ENV_VAR,
	type CronRunEntryData,
	DEFAULT_RUN_TIMEOUT_MS,
	type TaskRunDefaults,
	type TaskSnapshot,
	type ThinkingLevel,
} from "./types.ts";

const SUBCOMMANDS = ["list", "add", "run", "pause", "resume", "stop", "remove", "help"] as const;
const TARGET_SUBCOMMANDS = new Set(["run", "pause", "resume", "stop", "remove", "rm", "delete"]);
const RUNNING_REFRESH_MS = 1_000;
const IDLE_REFRESH_MS = 30_000;

export default function (pi: ExtensionAPI) {
	if (process.env[CRON_WORKER_ENV_VAR] === "1") {
		return;
	}

	pi.registerFlag("cron-file", {
		description: "Override path to project cron-tasks.json",
		type: "string",
	});

	pi.registerEntryRenderer<CronRunEntryData>(CRON_RUN_ENTRY_TYPE, renderCronRunEntry);

	let activeCtx: ExtensionContext | undefined;
	let scheduler: CronScheduler | undefined;
	let storePath: string | undefined;
	let untrustedExistingStore = false;
	let cachedModel: string | undefined;
	let cachedThinking: ThinkingLevel | undefined;
	let refreshTimer: ReturnType<typeof setInterval> | undefined;
	let refreshPeriodMs = 0;

	const clearRefreshTimer = () => {
		if (refreshTimer) {
			clearInterval(refreshTimer);
			refreshTimer = undefined;
			refreshPeriodMs = 0;
		}
	};

	const syncUi = (snapshots: readonly TaskSnapshot[]) => {
		const ctx = activeCtx;
		if (!ctx || !ctx.hasUI) return;

		const nowMs = Date.now();
		ctx.ui.setStatus("cron", formatCronStatusLine(snapshots, nowMs));
		ctx.ui.setWidget("cron-live", formatLiveWidgetLines(snapshots, nowMs, ctx.ui.theme));

		const hasRunning = snapshots.some((item) => item.runtime.phase === "running");
		const hasScheduled = snapshots.some((item) => item.runtime.phase === "scheduled");
		const desiredPeriod = hasRunning ? RUNNING_REFRESH_MS : hasScheduled ? IDLE_REFRESH_MS : 0;

		if (desiredPeriod === 0) {
			clearRefreshTimer();
			return;
		}

		if (desiredPeriod !== refreshPeriodMs) {
			clearRefreshTimer();
			refreshPeriodMs = desiredPeriod;
			refreshTimer = setInterval(() => {
				if (!scheduler || !activeCtx) {
					clearRefreshTimer();
					return;
				}
				syncUi(scheduler.getSnapshots());
			}, desiredPeriod);
			refreshTimer.unref();
		}
	};

	const readDefaults = (): TaskRunDefaults => {
		const ctx = activeCtx;
		return {
			cwd: ctx?.cwd ?? process.cwd(),
			model: cachedModel ?? (ctx?.model ? `${ctx.model.provider}/${ctx.model.id}` : undefined),
			thinkingLevel: cachedThinking ?? (ctx?.thinkingLevel as ThinkingLevel | undefined),
			isProjectTrusted: ctx?.isProjectTrusted() ?? false,
			defaultTimeoutMs: DEFAULT_RUN_TIMEOUT_MS,
		};
	};

	const createScheduler = (filePath: string): CronScheduler => {
		const store = new TaskStore(filePath);
		return new CronScheduler({
			store,
			runner: (request) => runIsolatedPiTask(request),
			callbacks: {
				getDefaults: readDefaults,
				onStateChange: (snapshots) => syncUi(snapshots),
				onRunComplete: (entry) => {
					if (!activeCtx) return;
					pi.appendEntry<CronRunEntryData>(CRON_RUN_ENTRY_TYPE, entry);
					if (entry.usage && entry.provider && entry.model) {
						pi.appendUsage({
							kind: "cron",
							provider: entry.provider,
							model: entry.model,
							usage: entry.usage,
							note: entry.taskName,
						});
					}
					if (activeCtx.hasUI && (entry.status === "failed" || entry.status === "timeout")) {
						const reason = entry.errorMessage ? `: ${entry.errorMessage}` : "";
						activeCtx.ui.notify(`[cron] "${entry.taskName}" ${entry.status}${reason}`, "error");
					}
				},
				onSkipOverlap: (task) => {
					if (activeCtx?.hasUI) {
						activeCtx.ui.notify(`[cron] Skipped overlapping run for "${task.name}" (still running).`, "warning");
					}
				},
				onPersistError: (error) => {
					if (activeCtx?.hasUI) {
						activeCtx.ui.notify(`[cron] Failed to save tasks: ${error.message}`, "error");
					}
				},
			},
		});
	};

	const ensureSchedulerStarted = async (ctx: ExtensionContext): Promise<CronScheduler> => {
		if (scheduler) return scheduler;

		const flagValue = pi.getFlag("cron-file");
		const explicitPath = typeof flagValue === "string" && flagValue.trim() ? flagValue.trim() : undefined;
		storePath = explicitPath ? path.resolve(ctx.cwd, explicitPath) : path.join(ctx.cwd, CONFIG_DIR_NAME, "cron-tasks.json");

		const store = new TaskStore(storePath);
		const instance = createScheduler(storePath);
		scheduler = instance;

		if (!explicitPath && !ctx.isProjectTrusted() && (await store.exists())) {
			untrustedExistingStore = true;
			instance.start([]);
			if (ctx.hasUI) {
				ctx.ui.notify(
					`[cron] Skipped project tasks in ${storePath} because this project is not trusted. Run /trust to enable.`,
					"warning",
				);
			}
			return instance;
		}

		untrustedExistingStore = false;
		const loaded = await store.load();
		for (const warning of loaded.warnings) {
			if (ctx.hasUI) ctx.ui.notify(`[cron] ${warning}`, "warning");
		}
		instance.start(loaded.tasks);
		return instance;
	};

	pi.on("session_start", async (_event, ctx) => {
		activeCtx = ctx;
		cachedModel = ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : undefined;
		cachedThinking = ctx.thinkingLevel as ThinkingLevel | undefined;

		if (!ctx.hasUI) return;
		await ensureSchedulerStarted(ctx);
	});

	pi.on("model_select", (event) => {
		cachedModel = `${event.model.provider}/${event.model.id}`;
	});

	pi.on("thinking_level_select", (event) => {
		cachedThinking = event.level as ThinkingLevel;
	});

	pi.on("session_shutdown", () => {
		clearRefreshTimer();
		scheduler?.stop();
		scheduler = undefined;
		untrustedExistingStore = false;
		if (activeCtx?.hasUI) {
			activeCtx.ui.setStatus("cron", undefined);
			activeCtx.ui.setWidget("cron-live", undefined);
		}
		activeCtx = undefined;
	});

	const openInteractiveMenu = async (ctx: ExtensionCommandContext, sched: CronScheduler): Promise<void> => {
		const snapshots = sched.getSnapshots();
		const nowMs = Date.now();
		const addOption = "+ Add new scheduled task";
		const taskOptions = snapshots.map(({ task, runtime }) => {
			let status = "paused";
			if (runtime.phase === "running") status = "running";
			else if (runtime.phase === "scheduled") status = `next ${formatCountdown(runtime.nextRunAt, nowMs)}`;
			return `${task.name} (${task.id}) | ${task.schedule} | ${status}`;
		});

		const picked = await ctx.ui.select("Scheduled tasks", [...taskOptions, addOption]);
		if (!picked) return;

		if (picked === addOption) {
			const scheduleRaw = await ctx.ui.input("Schedule (e.g. 5m, 30s, */15 * * * *, @hourly):", "5m");
			if (!scheduleRaw?.trim()) return;
			const validated = parseSchedule(scheduleRaw);
			if (!validated.ok) {
				ctx.ui.notify(`[cron] ${validated.error}`, "error");
				return;
			}
			const sourceChoice = await ctx.ui.select("Prompt source", ["Inline prompt", "Prompt file"]);
			if (!sourceChoice) return;

			let prompt: string | undefined;
			let promptFile: string | undefined;
			if (sourceChoice === "Prompt file") {
				const fileInput = await ctx.ui.input("Prompt file path (relative to project or absolute):", "");
				if (!fileInput?.trim()) return;
				const checked = await readPromptFile(fileInput, ctx.cwd);
				if (!checked.ok) {
					ctx.ui.notify(`[cron] ${checked.error}`, "error");
					return;
				}
				promptFile = fileInput.trim();
				const extra = await ctx.ui.input("Additional inline instructions (optional):", "");
				if (extra?.trim()) prompt = extra.trim();
			} else {
				const promptInput = await ctx.ui.input("Prompt to run in isolated context:", "");
				if (!promptInput?.trim()) return;
				prompt = promptInput.trim();
			}

			const name = await ctx.ui.input("Task name (optional):", "");
			const added = await sched.addTask({
				name: name?.trim() || undefined,
				schedule: scheduleRaw.trim(),
				prompt,
				promptFile,
			});
			if (!added.ok) {
				ctx.ui.notify(`[cron] ${added.error}`, "error");
				return;
			}
			ctx.ui.notify(`[cron] Added "${added.value.name}" (${added.value.id}) on ${added.value.schedule}.`, "info");
			return;
		}

		const chosenIndex = taskOptions.indexOf(picked);
		const selected = snapshots[chosenIndex];
		if (!selected) return;

		const actions: string[] = [];
		if (selected.runtime.phase === "running") {
			actions.push("Stop running task");
		} else {
			actions.push("Run now");
		}
		actions.push(selected.task.enabled ? "Pause" : "Resume");
		actions.push("Remove");

		const action = await ctx.ui.select(`Task: ${selected.task.name} (${selected.task.schedule})`, actions);
		if (!action) return;

		if (action === "Run now") {
			const triggered = sched.triggerNow(selected.task.id);
			if (!triggered.ok) {
				ctx.ui.notify(`[cron] ${triggered.error}`, "error");
				return;
			}
			ctx.ui.notify(`[cron] Started "${selected.task.name}" in an isolated context.`, "info");
			return;
		}

		if (action === "Stop running task") {
			const stopped = sched.stopRunning(selected.task.id);
			ctx.ui.notify(stopped.ok ? `[cron] Aborting "${selected.task.name}".` : `[cron] ${stopped.error}`, stopped.ok ? "info" : "error");
			return;
		}

		if (action === "Pause") {
			const paused = await sched.pauseTask(selected.task.id);
			ctx.ui.notify(paused.ok ? `[cron] Paused "${selected.task.name}".` : `[cron] ${paused.error}`, paused.ok ? "info" : "error");
			return;
		}

		if (action === "Resume") {
			const resumed = await sched.resumeTask(selected.task.id);
			ctx.ui.notify(resumed.ok ? `[cron] Resumed "${selected.task.name}".` : `[cron] ${resumed.error}`, resumed.ok ? "info" : "error");
			return;
		}

		if (action === "Remove") {
			const confirmed = await ctx.ui.confirm("Remove scheduled task?", `Delete "${selected.task.name}" (${selected.task.schedule})?`);
			if (!confirmed) return;
			const removed = await sched.removeTask(selected.task.id);
			ctx.ui.notify(removed.ok ? `[cron] Removed "${selected.task.name}".` : `[cron] ${removed.error}`, removed.ok ? "info" : "error");
		}
	};

	pi.registerCommand("cron", {
		description: "Manage project scheduled tasks running in isolated Pi contexts",
		getArgumentCompletions: (prefix: string): AutocompleteItem[] | null => {
			const trimmedStart = prefix.trimStart();
			const hasTrailingSpace = /\s$/.test(trimmedStart);
			const parts = trimmedStart ? trimmedStart.split(/\s+/) : [];

			if (parts.length === 0 || (parts.length === 1 && !hasTrailingSpace)) {
				const token = parts[0]?.toLowerCase() ?? "";
				const matches = SUBCOMMANDS.filter((sub) => sub.startsWith(token)).map((sub) => ({
					value: sub === "list" || sub === "help" ? sub : `${sub} `,
					label: sub,
				}));
				return matches.length > 0 ? matches : null;
			}

			const sub = parts[0].toLowerCase();
			if (!TARGET_SUBCOMMANDS.has(sub) || !scheduler) return null;

			const targetPrefix = hasTrailingSpace ? "" : (parts[1] ?? "").toLowerCase();
			if (parts.length > 2 || (parts.length === 2 && hasTrailingSpace)) return null;

			const items: AutocompleteItem[] = [];
			if (sub === "stop" && "all".startsWith(targetPrefix)) {
				items.push({ value: "stop all", label: "all", description: "Abort all running tasks" });
			}
			for (const { task, runtime } of scheduler.getSnapshots()) {
				if (task.name.toLowerCase().startsWith(targetPrefix) || task.id.toLowerCase().startsWith(targetPrefix)) {
					items.push({
						value: `${sub} ${task.name}`,
						label: task.name,
						description: `${task.id} | ${task.schedule} | ${runtime.phase}`,
					});
				}
			}
			return items.length > 0 ? items : null;
		},

		handler: async (args, ctx) => {
			activeCtx = ctx;
			const sched = await ensureSchedulerStarted(ctx);
			const parsed = parseCronCommand(args);

			if (!parsed.ok) {
				ctx.ui.notify(`[cron] ${parsed.error}`, "error");
				return;
			}

			const command = parsed.value;
			if (
				untrustedExistingStore &&
				(command.action === "menu" ||
					command.action === "add" ||
					command.action === "pause" ||
					command.action === "resume" ||
					command.action === "remove")
			) {
				ctx.ui.notify(
					`[cron] Project is not trusted and ${storePath} already exists. Run /trust first or pass --cron-file <path>.`,
					"warning",
				);
				return;
			}
			switch (command.action) {
				case "menu": {
					if (ctx.hasUI) {
						await openInteractiveMenu(ctx, sched);
					} else {
						ctx.ui.notify(formatTaskListText(sched.getSnapshots(), Date.now()), "info");
					}
					return;
				}
				case "list": {
					ctx.ui.notify(formatTaskListText(sched.getSnapshots(), Date.now()), "info");
					return;
				}
				case "help": {
					ctx.ui.notify(CRON_USAGE_TEXT, "info");
					return;
				}
				case "add": {
					const added = await sched.addTask({
						name: command.name,
						schedule: command.schedule,
						prompt: command.prompt,
						promptFile: command.promptFile,
						oneShot: command.oneShot,
						model: command.model,
						thinkingLevel: command.thinkingLevel,
						tools: command.tools,
						cwd: command.cwd,
						timeoutMs: command.timeoutMs,
					});
					if (!added.ok) {
						ctx.ui.notify(`[cron] ${added.error}`, "error");
						return;
					}
					const onceNote = added.value.oneShot ? " (once)" : "";
					ctx.ui.notify(
						`[cron] Added "${added.value.name}" (${added.value.id}) on ${added.value.schedule}${onceNote}.`,
						"info",
					);
					return;
				}
				case "run": {
					const triggered = sched.triggerNow(command.target);
					if (!triggered.ok) {
						ctx.ui.notify(`[cron] ${triggered.error}`, "error");
						return;
					}
					ctx.ui.notify(`[cron] Started "${command.target}" in an isolated context.`, "info");
					return;
				}
				case "pause": {
					const paused = await sched.pauseTask(command.target);
					ctx.ui.notify(
						paused.ok ? `[cron] Paused "${paused.value.name}" (${paused.value.id}).` : `[cron] ${paused.error}`,
						paused.ok ? "info" : "error",
					);
					return;
				}
				case "resume": {
					const resumed = await sched.resumeTask(command.target);
					ctx.ui.notify(
						resumed.ok ? `[cron] Resumed "${resumed.value.name}" (${resumed.value.id}).` : `[cron] ${resumed.error}`,
						resumed.ok ? "info" : "error",
					);
					return;
				}
				case "stop": {
					const stopped = sched.stopRunning(command.target);
					if (!stopped.ok) {
						ctx.ui.notify(`[cron] ${stopped.error}`, "error");
						return;
					}
					const count = stopped.value;
					ctx.ui.notify(
						count > 0 ? `[cron] Aborting ${count} running task${count === 1 ? "" : "s"}.` : "[cron] No tasks are running.",
						"info",
					);
					return;
				}
				case "remove": {
					const removed = await sched.removeTask(command.target);
					ctx.ui.notify(
						removed.ok ? `[cron] Removed "${removed.value.name}" (${removed.value.id}).` : `[cron] ${removed.error}`,
						removed.ok ? "info" : "error",
					);
					return;
				}
			}
		},
	});
}
