import {
	type CustomEntry,
	type EntryRenderOptions,
	getMarkdownTheme,
	type Theme,
} from "@earendil-works/pi-coding-agent";
import { Box, type Component, Markdown, Spacer, Text } from "@earendil-works/pi-tui";
import { formatClockTime, formatRunStepLines, formatStatusBadge, formatUsage } from "./format.ts";
import { formatDuration } from "./schedule.ts";
import type { CronRunEntryData } from "./types.ts";

const COLLAPSED_PREVIEW_LINES = 6;

export function renderCronRunEntry(
	entry: CustomEntry<CronRunEntryData>,
	options: EntryRenderOptions,
	theme: Theme,
): Component | undefined {
	const data = entry.data;
	if (!data) return undefined;

	const box = new Box(1, 1, (text) => theme.bg("customMessageBg", text));
	const badge = formatStatusBadge(data.status, theme);
	const triggerLabel = data.trigger === "manual" ? "manual" : data.schedule;
	const headerParts = [
		`${badge} ${theme.fg("accent", "[cron]")} ${theme.bold(data.taskName)}`,
		theme.fg("muted", triggerLabel),
		theme.fg("dim", formatDuration(data.durationMs)),
		theme.fg("dim", formatClockTime(data.finishedAt)),
	];
	box.addChild(new Text(headerParts.join(theme.fg("dim", " | ")), 0, 0));

	if (data.status !== "completed" && data.errorMessage) {
		box.addChild(new Text(theme.fg("error", `Error: ${data.errorMessage}`), 0, 0));
	}

	const trimmedOutput = data.output.trim();
	const steps = Array.isArray(data.steps) ? data.steps : [];

	if (options.expanded) {
		box.addChild(new Spacer(1));
		if (data.promptFile) {
			box.addChild(new Text(`${theme.fg("muted", "Prompt file: ")}${theme.fg("accent", data.promptFile)}`, 0, 0));
		}
		if (data.prompt.trim()) {
			box.addChild(new Text(`${theme.fg("muted", "Prompt: ")}${theme.fg("dim", data.prompt)}`, 0, 0));
		}

		if (steps.length > 0) {
			box.addChild(new Spacer(1));
			box.addChild(new Text(theme.fg("muted", `Steps (${steps.length}):`), 0, 0));
			for (const step of steps) {
				for (const line of formatRunStepLines(step, theme, "  ")) {
					box.addChild(new Text(line, 0, 0));
				}
			}
		}

		box.addChild(new Spacer(1));
		if (trimmedOutput) {
			box.addChild(new Markdown(trimmedOutput, 0, 0, getMarkdownTheme()));
		} else {
			box.addChild(new Text(theme.fg("muted", "(no output)"), 0, 0));
		}

		const usageText = formatUsage(data.usage, data.turns, data.model);
		if (usageText) {
			box.addChild(new Spacer(1));
			box.addChild(new Text(theme.fg("dim", usageText), 0, 0));
		}

		return box;
	}

	if (trimmedOutput) {
		const lines = trimmedOutput.split("\n");
		const previewLines = lines.slice(0, COLLAPSED_PREVIEW_LINES);
		box.addChild(new Text(previewLines.join("\n"), 0, 0));
		if (lines.length > COLLAPSED_PREVIEW_LINES) {
			const remaining = lines.length - COLLAPSED_PREVIEW_LINES;
			box.addChild(new Text(theme.fg("muted", `... +${remaining} more line${remaining === 1 ? "" : "s"}`), 0, 0));
		}
	} else if (data.status === "completed") {
		box.addChild(new Text(theme.fg("muted", "(no output)"), 0, 0));
	}

	const footerParts: string[] = [];
	const toolSteps = steps.filter((step) => step.kind === "tool");
	if (toolSteps.length > 0) {
		const failedTools = toolSteps.filter((step) => step.status === "error").length;
		const errNote = failedTools > 0 ? ` (${failedTools} err)` : "";
		footerParts.push(`${toolSteps.length} tool${toolSteps.length === 1 ? "" : "s"}${errNote}`);
	}
	const usageText = formatUsage(data.usage, data.turns, data.model);
	if (usageText) footerParts.push(usageText);
	footerParts.push(options.keyHint("app.tools.expand", "to expand"));

	box.addChild(new Text(theme.fg("dim", footerParts.join(" | ")), 0, 0));
	return box;
}
