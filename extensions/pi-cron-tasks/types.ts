export type TaskId = string & { readonly __brand: "TaskId" };

export function asTaskId(value: string): TaskId {
	return value as TaskId;
}

export type ThinkingLevel = "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";

export const THINKING_LEVELS: readonly ThinkingLevel[] = [
	"off",
	"minimal",
	"low",
	"medium",
	"high",
	"xhigh",
	"max",
] as const;

export type RunStatus = "completed" | "failed" | "aborted" | "timeout";

export type RunTrigger = "schedule" | "manual";

export interface ScheduledTask {
	id: TaskId;
	name: string;
	schedule: string;
	prompt?: string;
	promptFile?: string;
	enabled: boolean;
	oneShot: boolean;
	cwd?: string;
	model?: string;
	thinkingLevel?: ThinkingLevel;
	tools?: string[];
	timeoutMs?: number;
	createdAt: string;
	lastRunAt?: string;
	lastStatus?: RunStatus;
	runCount: number;
}

export type RunStepStatus = "running" | "ok" | "error";

export type RunStep =
	| {
			kind: "tool";
			name: string;
			summary: string;
			status: RunStepStatus;
			durationMs?: number;
			outputPreview?: string;
	  }
	| {
			kind: "retry";
			attempt: number;
			maxAttempts?: number;
			reason?: string;
	  };

export type RunActivityPhase = "starting" | "thinking" | "responding" | "tool" | "retrying";

export interface RunProgress {
	turn: number;
	phase: RunActivityPhase;
	steps: RunStep[];
	streamingPreview?: string;
}

export type TaskRuntimeState =
	| { phase: "disabled" }
	| { phase: "scheduled"; nextRunAt: number }
	| { phase: "running"; runId: string; startedAt: number; trigger: RunTrigger; progress: RunProgress }
	| { phase: "stopped" };

export interface RunUsage {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	totalTokens: number;
	cost: {
		input: number;
		output: number;
		cacheRead: number;
		cacheWrite: number;
		total: number;
	};
}

export interface CronRunEntryData {
	runId: string;
	taskId: string;
	taskName: string;
	schedule: string;
	prompt: string;
	promptFile?: string;
	trigger: RunTrigger;
	status: RunStatus;
	startedAt: string;
	finishedAt: string;
	durationMs: number;
	output: string;
	errorMessage?: string;
	steps: RunStep[];
	turns: number;
	provider?: string;
	model?: string;
	usage?: RunUsage;
}

export interface TaskRunDefaults {
	cwd: string;
	model?: string;
	thinkingLevel?: ThinkingLevel;
	isProjectTrusted: boolean;
	defaultTimeoutMs: number;
}

export interface TaskRunRequest {
	runId: string;
	task: ScheduledTask;
	trigger: RunTrigger;
	defaults: TaskRunDefaults;
	signal: AbortSignal;
	onProgress: (progress: RunProgress) => void;
}

export type TaskRunner = (request: TaskRunRequest) => Promise<CronRunEntryData>;

export interface TaskSnapshot {
	task: ScheduledTask;
	runtime: TaskRuntimeState;
}

export const CRON_RUN_ENTRY_TYPE = "cron-task-run";
export const CRON_WORKER_ENV_VAR = "PI_CRON_WORKER";
export const DEFAULT_RUN_TIMEOUT_MS = 10 * 60 * 1000;
