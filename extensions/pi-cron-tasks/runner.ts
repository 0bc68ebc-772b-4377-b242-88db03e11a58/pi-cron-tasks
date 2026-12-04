import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { resolveTaskPrompt } from "./prompt-source.ts";
import {
	CRON_WORKER_ENV_VAR,
	type CronRunEntryData,
	type RunActivityPhase,
	type RunProgress,
	type RunStatus,
	type RunStep,
	type RunUsage,
	type ScheduledTask,
	type TaskRunDefaults,
	type TaskRunRequest,
} from "./types.ts";

const MAX_OUTPUT_BYTES = 50 * 1024;
const KILL_GRACE_MS = 5_000;

export interface PiInvocation {
	command: string;
	args: string[];
}

export interface RunnerOptions {
	resolveInvocation?: (args: string[]) => PiInvocation;
	killGraceMs?: number;
}

interface ProcessOutcome {
	code: number | null;
	signal: NodeJS.Signals | null;
	spawnError?: Error;
}

interface ParsedAssistantMessage {
	role: "assistant";
	content?: Array<{ type?: string; text?: string }>;
	provider?: string;
	model?: string;
	stopReason?: string;
	errorMessage?: string;
	usage?: {
		input?: number;
		output?: number;
		cacheRead?: number;
		cacheWrite?: number;
		totalTokens?: number;
		cost?: {
			input?: number;
			output?: number;
			cacheRead?: number;
			cacheWrite?: number;
			total?: number;
		};
	};
}

export function buildPiArgs(task: ScheduledTask, defaults: TaskRunDefaults, resolvedPrompt?: string): string[] {
	const args: string[] = ["--mode", "json", "-p", "--no-session"];
	const model = task.model ?? defaults.model;
	if (model) {
		args.push("--model", model);
	}
	const thinking = task.thinkingLevel ?? (!task.model ? defaults.thinkingLevel : undefined);
	if (thinking) {
		args.push("--thinking", thinking);
	}
	if (task.tools && task.tools.length > 0) {
		args.push("--tools", task.tools.join(","));
	}
	args.push(defaults.isProjectTrusted ? "--approve" : "--no-approve");
	args.push("--", resolvedPrompt ?? task.prompt ?? "");
	return args;
}

export function getPiInvocation(args: string[]): PiInvocation {
	const currentScript = process.argv[1];
	const isBunVirtualScript =
		currentScript !== undefined &&
		(currentScript.startsWith("/$bunfs/root/") || /^[A-Za-z]:[\\/]~BUN[\\/]root[\\/]/.test(currentScript));
	if (currentScript && !isBunVirtualScript && fs.existsSync(currentScript)) {
		return { command: process.execPath, args: [currentScript, ...args] };
	}

	const execName = path.basename(process.execPath).toLowerCase();
	if (!/^(node|bun)(\.exe)?$/.test(execName)) {
		return { command: process.execPath, args };
	}

	return { command: "pi", args };
}

function summarizeToolArgs(toolName: string, args: unknown): string {
	if (!args || typeof args !== "object") return "";
	const record = args as Record<string, unknown>;
	const candidate =
		toolName === "bash" || toolName === "powershell"
			? record.command
			: record.path ?? record.file_path ?? record.pattern ?? record.query ?? record.url;
	if (typeof candidate === "string" && candidate.trim()) {
		const singleLine = candidate.trim().replace(/\s+/g, " ");
		return singleLine.length > 64 ? `${singleLine.slice(0, 61)}...` : singleLine;
	}
	const serialized = JSON.stringify(record);
	if (!serialized || serialized === "{}") return "";
	return serialized.length > 64 ? `${serialized.slice(0, 61)}...` : serialized;
}

function truncateUtf8(text: string, maxBytes: number): string {
	const totalBytes = Buffer.byteLength(text, "utf-8");
	if (totalBytes <= maxBytes) return text;
	let sliced = text.slice(0, maxBytes);
	while (Buffer.byteLength(sliced, "utf-8") > maxBytes) {
		sliced = sliced.slice(0, -1);
	}
	const omitted = totalBytes - Buffer.byteLength(sliced, "utf-8");
	return `${sliced}\n\n[Output truncated: ${omitted} bytes omitted]`;
}

function extractLastLinePreview(text: string, maxLen = 72): string | undefined {
	const last = text
		.split("\n")
		.map((part) => part.trim().replace(/\s+/g, " "))
		.filter(Boolean)
		.at(-1);
	if (!last) return undefined;
	return last.length > maxLen ? `${last.slice(0, maxLen - 3)}...` : last;
}

function extractResultTextPreview(result: unknown): string | undefined {
	if (!result || typeof result !== "object") return undefined;
	const record = result as { content?: unknown };
	if (!Array.isArray(record.content)) return undefined;
	const texts = record.content
		.filter((part): part is { type: "text"; text: string } => {
			if (!part || typeof part !== "object") return false;
			const item = part as { type?: unknown; text?: unknown };
			return item.type === "text" && typeof item.text === "string";
		})
		.map((part) => part.text);
	if (texts.length === 0) return undefined;
	return extractLastLinePreview(texts.join("\n"));
}

export interface CollectedRunEvents {
	output: string;
	steps: RunStep[];
	turns: number;
	provider?: string;
	model?: string;
	stopReason?: string;
	errorMessage?: string;
	usage?: RunUsage;
}

export function createJsonEventCollector(onProgress: (progress: RunProgress) => void): {
	pushLine: (line: string) => void;
	snapshot: (finalize?: boolean) => CollectedRunEvents;
} {
	const steps: RunStep[] = [];
	const toolStepIndex = new Map<string, number>();
	const toolStartedAt = new Map<string, number>();
	const usage: RunUsage = {
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 0,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
	let hasUsage = false;
	let turns = 0;
	let currentTurn = 0;
	let phase: RunActivityPhase = "starting";
	let finalOutput = "";
	let streamingText = "";
	let streamingThinking = "";
	let streamingPreview: string | undefined;
	let provider: string | undefined;
	let model: string | undefined;
	let stopReason: string | undefined;
	let errorMessage: string | undefined;
	let syntheticToolCounter = 0;

	const cloneSteps = (finalize = false): RunStep[] =>
		steps.map((step) => {
			if (step.kind === "tool" && finalize && step.status === "running") {
				return { ...step, status: "error" };
			}
			return { ...step };
		});

	const emitProgress = () => {
		onProgress({
			turn: currentTurn,
			phase,
			steps: cloneSteps(false),
			streamingPreview,
		});
	};

	const pushLine = (line: string) => {
		const trimmed = line.trim();
		if (!trimmed) return;
		let event: Record<string, unknown>;
		try {
			const parsed = JSON.parse(trimmed);
			if (!parsed || typeof parsed !== "object") return;
			event = parsed as Record<string, unknown>;
		} catch {
			return;
		}

		if (event.type === "turn_start") {
			currentTurn += 1;
			phase = "thinking";
			streamingText = "";
			streamingThinking = "";
			streamingPreview = undefined;
			emitProgress();
			return;
		}

		if (event.type === "auto_retry_start") {
			const attempt = typeof event.attempt === "number" ? event.attempt : 1;
			const maxAttempts = typeof event.maxAttempts === "number" ? event.maxAttempts : undefined;
			const reason =
				typeof event.errorMessage === "string" ? extractLastLinePreview(event.errorMessage, 64) : undefined;
			steps.push({ kind: "retry", attempt, maxAttempts, reason });
			phase = "retrying";
			streamingPreview = undefined;
			emitProgress();
			return;
		}

		if (event.type === "tool_execution_start" && typeof event.toolName === "string") {
			if (event.parentToolCallId) return;
			const id =
				typeof event.toolCallId === "string" && event.toolCallId
					? event.toolCallId
					: `tool-${++syntheticToolCounter}`;
			const summary = summarizeToolArgs(event.toolName, event.args);
			toolStepIndex.set(id, steps.length);
			toolStartedAt.set(id, Date.now());
			steps.push({
				kind: "tool",
				name: event.toolName,
				summary,
				status: "running",
			});
			phase = "tool";
			streamingPreview = undefined;
			emitProgress();
			return;
		}

		if (event.type === "tool_execution_update" && typeof event.toolCallId === "string") {
			if (event.parentToolCallId) return;
			const idx = toolStepIndex.get(event.toolCallId);
			if (idx === undefined) return;
			const step = steps[idx];
			if (!step || step.kind !== "tool") return;
			const preview = extractResultTextPreview(event.partialResult);
			if (preview && preview !== step.outputPreview) {
				step.outputPreview = preview;
				emitProgress();
			}
			return;
		}

		if (event.type === "tool_execution_end" && typeof event.toolCallId === "string") {
			if (event.parentToolCallId) return;
			const idx = toolStepIndex.get(event.toolCallId);
			if (idx === undefined) return;
			const step = steps[idx];
			if (!step || step.kind !== "tool") return;
			const isError = event.isError === true;
			const started = toolStartedAt.get(event.toolCallId);
			const durationMs =
				typeof event.durationMs === "number" && Number.isFinite(event.durationMs)
					? Math.max(0, Math.round(event.durationMs))
					: started !== undefined
						? Math.max(0, Date.now() - started)
						: undefined;
			step.status = isError ? "error" : "ok";
			if (durationMs !== undefined) step.durationMs = durationMs;
			if (isError) {
				const errPreview = extractResultTextPreview(event.result);
				if (errPreview) step.outputPreview = errPreview;
			} else {
				step.outputPreview = undefined;
			}
			const hasStillRunningTool = steps.some((item) => item.kind === "tool" && item.status === "running");
			if (!hasStillRunningTool) {
				phase = "thinking";
			}
			emitProgress();
			return;
		}

		if (event.type === "message_update" && event.assistantMessageEvent && typeof event.assistantMessageEvent === "object") {
			const deltaEvent = event.assistantMessageEvent as { type?: unknown; delta?: unknown };
			if (deltaEvent.type === "text_delta" && typeof deltaEvent.delta === "string") {
				streamingText += deltaEvent.delta;
				phase = "responding";
				const preview = extractLastLinePreview(streamingText);
				if (preview && preview !== streamingPreview) {
					streamingPreview = preview;
					emitProgress();
				}
			} else if (deltaEvent.type === "thinking_delta" && typeof deltaEvent.delta === "string") {
				streamingThinking += deltaEvent.delta;
				if (phase !== "responding") {
					phase = "thinking";
					const preview = extractLastLinePreview(streamingThinking, 64);
					const labeled = preview ? `think: ${preview}` : undefined;
					if (labeled && labeled !== streamingPreview) {
						streamingPreview = labeled;
						emitProgress();
					}
				}
			}
			return;
		}

		if (event.type === "message_end" && event.message && typeof event.message === "object") {
			const message = event.message as ParsedAssistantMessage;
			if (message.role !== "assistant") return;

			turns += 1;
			if (currentTurn < turns) currentTurn = turns;
			streamingText = "";
			streamingThinking = "";
			streamingPreview = undefined;
			if (typeof message.provider === "string") provider = message.provider;
			if (typeof message.model === "string") model = message.model;
			if (typeof message.stopReason === "string") stopReason = message.stopReason;
			if (typeof message.errorMessage === "string" && message.errorMessage.trim()) {
				errorMessage = message.errorMessage.trim();
			}

			if (Array.isArray(message.content)) {
				const texts = message.content
					.filter((part): part is { type: "text"; text: string } => part.type === "text" && typeof part.text === "string")
					.map((part) => part.text);
				if (texts.length > 0) {
					finalOutput = texts.join("\n").trim();
				}
			}

			if (message.usage) {
				hasUsage = true;
				usage.input += message.usage.input ?? 0;
				usage.output += message.usage.output ?? 0;
				usage.cacheRead += message.usage.cacheRead ?? 0;
				usage.cacheWrite += message.usage.cacheWrite ?? 0;
				usage.totalTokens = message.usage.totalTokens ?? usage.input + usage.output + usage.cacheRead + usage.cacheWrite;
				if (message.usage.cost) {
					usage.cost.input += message.usage.cost.input ?? 0;
					usage.cost.output += message.usage.cost.output ?? 0;
					usage.cost.cacheRead += message.usage.cost.cacheRead ?? 0;
					usage.cost.cacheWrite += message.usage.cost.cacheWrite ?? 0;
					usage.cost.total += message.usage.cost.total ?? 0;
				}
			}
			emitProgress();
		}
	};

	return {
		pushLine,
		snapshot: (finalize = false) => ({
			output: truncateUtf8(finalOutput, MAX_OUTPUT_BYTES),
			steps: cloneSteps(finalize),
			turns,
			provider,
			model,
			stopReason,
			errorMessage,
			usage: hasUsage
				? {
						...usage,
						cost: { ...usage.cost },
					}
				: undefined,
		}),
	};
}

export async function runIsolatedPiTask(
	request: TaskRunRequest,
	options: RunnerOptions = {},
): Promise<CronRunEntryData> {
	const startedMs = Date.now();
	const startedAt = new Date(startedMs).toISOString();

	if (request.signal.aborted) {
		return {
			runId: request.runId,
			taskId: request.task.id,
			taskName: request.task.name,
			schedule: request.task.schedule,
			prompt: request.task.prompt ?? "",
			promptFile: request.task.promptFile,
			trigger: request.trigger,
			status: "aborted",
			startedAt,
			finishedAt: startedAt,
			durationMs: 0,
			output: "",
			errorMessage: "Task was aborted before starting.",
			steps: [],
			turns: 0,
		};
	}

	const resolvedPromptResult = await resolveTaskPrompt(request.task, request.defaults.cwd);
	if (!resolvedPromptResult.ok) {
		const finishedMs = Date.now();
		return {
			runId: request.runId,
			taskId: request.task.id,
			taskName: request.task.name,
			schedule: request.task.schedule,
			prompt: request.task.prompt ?? "",
			promptFile: request.task.promptFile,
			trigger: request.trigger,
			status: "failed",
			startedAt,
			finishedAt: new Date(finishedMs).toISOString(),
			durationMs: Math.max(0, finishedMs - startedMs),
			output: "",
			errorMessage: resolvedPromptResult.error,
			steps: [],
			turns: 0,
		};
	}

	const resolvedPrompt = resolvedPromptResult.value;
	const effectiveCwd = request.task.cwd ? path.resolve(request.defaults.cwd, request.task.cwd) : request.defaults.cwd;
	const args = buildPiArgs(request.task, request.defaults, resolvedPrompt);
	const invocation = (options.resolveInvocation ?? getPiInvocation)(args);
	const timeoutMs = request.task.timeoutMs ?? request.defaults.defaultTimeoutMs;
	const killGraceMs = options.killGraceMs ?? KILL_GRACE_MS;

	const collector = createJsonEventCollector(request.onProgress);
	let stderr = "";
	let wasAborted = false;
	let timedOut = false;

	request.onProgress({
		turn: 0,
		phase: "starting",
		steps: [],
		streamingPreview: "starting isolated pi session...",
	});

	const outcome = await new Promise<ProcessOutcome>((resolve) => {
		let settled = false;
		let exited = false;
		let closed = false;
		let killTimer: ReturnType<typeof setTimeout> | undefined;
		let timeoutTimer: ReturnType<typeof setTimeout> | undefined;
		let stdoutBuffer = "";
		let child: ReturnType<typeof spawn> | undefined;

		const finish = (result: ProcessOutcome) => {
			if (settled) return;
			settled = true;
			closed = true;
			if (killTimer) clearTimeout(killTimer);
			if (timeoutTimer) clearTimeout(timeoutTimer);
			request.signal.removeEventListener("abort", onAbort);
			resolve(result);
		};

		const terminateChild = () => {
			if (!child || closed || exited || child.exitCode !== null || child.signalCode !== null) return;
			child.kill("SIGTERM");
			killTimer = setTimeout(() => {
				if (child && !closed && !exited) {
					child.kill("SIGKILL");
				}
			}, killGraceMs);
			killTimer.unref();
		};

		const onAbort = () => {
			wasAborted = true;
			terminateChild();
		};

		try {
			child = spawn(invocation.command, invocation.args, {
				cwd: effectiveCwd,
				shell: false,
				stdio: ["ignore", "pipe", "pipe"],
				env: {
					...process.env,
					[CRON_WORKER_ENV_VAR]: "1",
				},
			});
		} catch (error) {
			finish({
				code: null,
				signal: null,
				spawnError: error instanceof Error ? error : new Error(String(error)),
			});
			return;
		}

		if (timeoutMs > 0) {
			timeoutTimer = setTimeout(() => {
				timedOut = true;
				terminateChild();
			}, timeoutMs);
			timeoutTimer.unref();
		}

		child.stdout?.on("data", (chunk: Buffer | string) => {
			const parts = chunk.toString().split("\n");
			parts[0] = stdoutBuffer + parts[0];
			stdoutBuffer = parts.pop() ?? "";
			for (const line of parts) {
				collector.pushLine(line);
			}
		});

		child.stderr?.on("data", (chunk: Buffer | string) => {
			if (stderr.length < MAX_OUTPUT_BYTES) {
				stderr += chunk.toString();
			}
		});

		child.on("exit", () => {
			exited = true;
		});

		child.on("close", (code, terminationSignal) => {
			if (stdoutBuffer.trim()) {
				collector.pushLine(stdoutBuffer);
			}
			finish({ code, signal: terminationSignal });
		});

		child.on("error", (error) => {
			finish({ code: null, signal: null, spawnError: error });
		});

		if (request.signal.aborted) {
			onAbort();
		} else {
			request.signal.addEventListener("abort", onAbort, { once: true });
		}
	});

	const finishedMs = Date.now();
	const collected = collector.snapshot(true);
	const trimmedStderr = stderr.trim();

	let status: RunStatus;
	let errorMessage = collected.errorMessage;

	if (timedOut) {
		status = "timeout";
		errorMessage = `Task timed out after ${Math.round(timeoutMs / 1_000)}s.`;
	} else if (wasAborted || collected.stopReason === "aborted") {
		status = "aborted";
		errorMessage ||= "Task was aborted.";
	} else if (outcome.spawnError) {
		status = "failed";
		errorMessage = `Failed to spawn pi: ${outcome.spawnError.message}`;
	} else if (outcome.signal) {
		status = "failed";
		errorMessage ||= `Process terminated by signal ${outcome.signal}.`;
	} else if (outcome.code !== 0) {
		status = "failed";
		errorMessage ||= trimmedStderr || `Process exited with code ${outcome.code}.`;
	} else if (collected.stopReason === "error") {
		status = "failed";
		errorMessage ||= trimmedStderr || "Assistant run ended with an error.";
	} else {
		status = "completed";
	}

	return {
		runId: request.runId,
		taskId: request.task.id,
		taskName: request.task.name,
		schedule: request.task.schedule,
		prompt: resolvedPrompt,
		promptFile: request.task.promptFile,
		trigger: request.trigger,
		status,
		startedAt,
		finishedAt: new Date(finishedMs).toISOString(),
		durationMs: Math.max(0, finishedMs - startedMs),
		output: collected.output,
		errorMessage,
		steps: collected.steps,
		turns: collected.turns,
		provider: collected.provider,
		model: collected.model,
		usage: collected.usage,
	};
}
