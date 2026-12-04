import { formatTaskPromptSummary } from "./prompt-source.ts";
import { formatCountdown, formatDuration } from "./schedule.ts";
import type { RunProgress, RunStatus, RunStep, RunUsage, TaskSnapshot } from "./types.ts";

const SINGLE_TASK_WIDGET_STEPS = 5;
const MULTI_TASK_WIDGET_STEPS = 3;

export interface TextStyler {
	fg(color: "accent" | "dim" | "error" | "muted" | "success" | "warning", text: string): string;
}

export function formatTokens(count: number): string {
	if (count < 1_000) return String(count);
	if (count < 10_000) return `${(count / 1_000).toFixed(1)}k`;
	if (count < 1_000_000) return `${Math.round(count / 1_000)}k`;
	return `${(count / 1_000_000).toFixed(1)}M`;
}

export function formatUsage(usage: RunUsage | undefined, turns: number, model: string | undefined): string {
	const parts: string[] = [];
	if (turns > 0) parts.push(`${turns} turn${turns === 1 ? "" : "s"}`);
	if (usage) {
		if (usage.input > 0) parts.push(`in:${formatTokens(usage.input)}`);
		if (usage.output > 0) parts.push(`out:${formatTokens(usage.output)}`);
		if (usage.cacheRead > 0) parts.push(`cache:${formatTokens(usage.cacheRead)}`);
		if (usage.cost.total > 0) parts.push(`$${usage.cost.total.toFixed(4)}`);
	}
	if (model) parts.push(model);
	return parts.join(" | ");
}

export function formatClockTime(iso: string): string {
	const date = new Date(iso);
	if (Number.isNaN(date.getTime())) return iso;
	return date.toLocaleTimeString("en-GB", { hour12: false });
}

export function formatStatusBadge(status: RunStatus, styler: TextStyler): string {
	switch (status) {
		case "completed":
			return styler.fg("success", "[OK]");
		case "failed":
			return styler.fg("error", "[ERR]");
		case "timeout":
			return styler.fg("warning", "[TIMEOUT]");
		case "aborted":
			return styler.fg("muted", "[ABORT]");
	}
}

export function formatCronStatusLine(snapshots: readonly TaskSnapshot[], nowMs: number): string | undefined {
	if (snapshots.length === 0) return undefined;

	const running = snapshots.filter((item) => item.runtime.phase === "running");
	if (running.length === 1) {
		const active = running[0];
		const elapsed =
			active.runtime.phase === "running" ? formatDuration(nowMs - active.runtime.startedAt) : "0s";
		return `cron: running ${active.task.name} (${elapsed})`;
	}
	if (running.length > 1) {
		return `cron: ${running.length} running`;
	}

	const scheduled = snapshots.filter(
		(item): item is TaskSnapshot & { runtime: { phase: "scheduled"; nextRunAt: number } } =>
			item.runtime.phase === "scheduled",
	);
	if (scheduled.length > 0) {
		const earliest = scheduled.reduce((best, current) =>
			current.runtime.nextRunAt < best.runtime.nextRunAt ? current : best,
		);
		const countdown = formatCountdown(earliest.runtime.nextRunAt, nowMs);
		return `cron: ${scheduled.length} active (next: ${earliest.task.name} ${countdown})`;
	}

	return `cron: ${snapshots.length} paused`;
}

export function formatRunStepLines(step: RunStep, styler: TextStyler, indent = "  "): string[] {
	if (step.kind === "retry") {
		const count = step.maxAttempts ? `${step.attempt}/${step.maxAttempts}` : `${step.attempt}`;
		const reason = step.reason ? `: ${styler.fg("dim", step.reason)}` : "";
		return [`${indent}${styler.fg("warning", "[RETRY]")} attempt ${count}${reason}`];
	}

	const badge =
		step.status === "ok"
			? styler.fg("success", "[OK]")
			: step.status === "error"
				? styler.fg("error", "[ERR]")
				: styler.fg("warning", "[..]");
	const summary = step.summary ? `: ${styler.fg("dim", step.summary)}` : "";
	const duration = step.durationMs !== undefined ? ` ${styler.fg("dim", `(${formatDuration(step.durationMs)})`)}` : "";
	const lines = [`${indent}${badge} ${styler.fg("accent", step.name)}${summary}${duration}`];

	if (step.outputPreview) {
		const color = step.status === "error" ? "error" : "dim";
		lines.push(`${indent}  > ${styler.fg(color, step.outputPreview)}`);
	}
	return lines;
}

export function formatLiveWidgetLines(
	snapshots: readonly TaskSnapshot[],
	nowMs: number,
	styler: TextStyler,
): string[] | undefined {
	const running = snapshots.filter(
		(item): item is TaskSnapshot & { runtime: { phase: "running"; startedAt: number; progress: RunProgress } } =>
			item.runtime.phase === "running",
	);
	if (running.length === 0) return undefined;

	const maxStepsPerTask = running.length === 1 ? SINGLE_TASK_WIDGET_STEPS : MULTI_TASK_WIDGET_STEPS;
	const lines: string[] = [];

	for (const item of running) {
		const { progress } = item.runtime;
		const elapsed = formatDuration(nowMs - item.runtime.startedAt);
		const metaParts = [elapsed];
		if (progress.turn > 0) {
			metaParts.push(`turn ${progress.turn}`);
		} else {
			metaParts.push(progress.phase);
		}
		lines.push(
			`${styler.fg("warning", "[RUN]")} ${styler.fg("accent", `[cron] ${item.task.name}`)} ${styler.fg("muted", `(${metaParts.join(" | ")})`)}`,
		);

		const totalSteps = progress.steps.length;
		const visibleSteps = progress.steps.slice(-maxStepsPerTask);
		const hiddenCount = totalSteps - visibleSteps.length;
		if (hiddenCount > 0) {
			lines.push(`  ${styler.fg("dim", `... +${hiddenCount} earlier step${hiddenCount === 1 ? "" : "s"}`)}`);
		}

		for (const step of visibleSteps) {
			lines.push(...formatRunStepLines(step, styler, "  "));
		}

		const hasRunningToolWithPreview = visibleSteps.some(
			(step) => step.kind === "tool" && step.status === "running" && Boolean(step.outputPreview),
		);
		if (progress.streamingPreview && !hasRunningToolWithPreview) {
			lines.push(`  > ${styler.fg("dim", progress.streamingPreview)}`);
		}
	}

	return lines;
}

export function formatTaskListText(snapshots: readonly TaskSnapshot[], nowMs: number): string {
	if (snapshots.length === 0) {
		return "No scheduled tasks in this project. Use /cron add <schedule> <prompt> to create one.";
	}

	const lines: string[] = [`Scheduled tasks (${snapshots.length}):`];
	for (const { task, runtime } of snapshots) {
		let stateLabel: string;
		switch (runtime.phase) {
			case "running":
				stateLabel = `running (${formatDuration(nowMs - runtime.startedAt)})`;
				break;
			case "scheduled":
				stateLabel = `next ${formatCountdown(runtime.nextRunAt, nowMs)}`;
				break;
			case "disabled":
				stateLabel = "paused";
				break;
			case "stopped":
				stateLabel = "stopped";
				break;
		}
		const flags = task.oneShot ? " [once]" : "";
		const lastInfo = task.lastStatus ? ` | last: ${task.lastStatus}` : "";
		const runsInfo = task.runCount > 0 ? ` | runs: ${task.runCount}` : "";
		const summary = formatTaskPromptSummary(task);
		const promptPreview = summary.length > 56 ? `${summary.slice(0, 53)}...` : summary;
		lines.push(
			`  ${task.id}  ${task.name}  (${task.schedule}${flags})  [${stateLabel}${lastInfo}${runsInfo}]`,
		);
		lines.push(`      ${promptPreview}`);
	}
	return lines.join("\n");
}
