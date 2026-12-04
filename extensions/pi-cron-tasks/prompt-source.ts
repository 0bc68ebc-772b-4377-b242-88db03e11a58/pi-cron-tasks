import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { ParseResult } from "./schedule.ts";
import type { ScheduledTask } from "./types.ts";

export function resolvePromptFilePath(promptFile: string, baseCwd: string): string {
	const trimmed = promptFile.trim();
	if (trimmed === "~") return os.homedir();
	if (trimmed.startsWith("~/") || trimmed.startsWith("~\\")) {
		return path.join(os.homedir(), trimmed.slice(2));
	}
	return path.resolve(baseCwd, trimmed);
}

export async function readPromptFile(promptFile: string, baseCwd: string): Promise<ParseResult<string>> {
	const trimmed = promptFile.trim();
	if (!trimmed) {
		return { ok: false, error: "Prompt file path cannot be empty." };
	}

	const resolved = resolvePromptFilePath(trimmed, baseCwd);
	let stat;
	try {
		stat = await fs.stat(resolved);
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		if (code === "ENOENT") {
			return { ok: false, error: `Prompt file not found: ${resolved}` };
		}
		const message = error instanceof Error ? error.message : String(error);
		return { ok: false, error: `Cannot access prompt file "${resolved}": ${message}` };
	}

	if (!stat.isFile()) {
		return { ok: false, error: `Prompt path is not a file: ${resolved}` };
	}

	let content: string;
	try {
		content = await fs.readFile(resolved, "utf-8");
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		return { ok: false, error: `Failed to read prompt file "${resolved}": ${message}` };
	}

	const normalized = content.trim();
	if (!normalized) {
		return { ok: false, error: `Prompt file is empty: ${resolved}` };
	}

	return { ok: true, value: normalized };
}

export async function resolveTaskPrompt(
	task: Pick<ScheduledTask, "prompt" | "promptFile">,
	baseCwd: string,
): Promise<ParseResult<string>> {
	const inlinePrompt = task.prompt?.trim();
	const promptFile = task.promptFile?.trim();

	if (promptFile) {
		const fileResult = await readPromptFile(promptFile, baseCwd);
		if (!fileResult.ok) return fileResult;
		if (inlinePrompt) {
			return { ok: true, value: `${fileResult.value}\n\n${inlinePrompt}` };
		}
		return fileResult;
	}

	if (inlinePrompt) {
		return { ok: true, value: inlinePrompt };
	}

	return { ok: false, error: "Task has neither prompt text nor promptFile." };
}

export function formatTaskPromptSummary(task: Pick<ScheduledTask, "prompt" | "promptFile">): string {
	const file = task.promptFile?.trim();
	const inline = task.prompt?.trim();
	if (file && inline) {
		return `file: ${file} + ${inline}`;
	}
	if (file) {
		return `file: ${file}`;
	}
	return inline ?? "";
}
