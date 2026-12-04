import { type ParseResult, parseDurationMs, parseSchedule } from "./schedule.ts";
import { THINKING_LEVELS, type ThinkingLevel } from "./types.ts";

export interface AddCommandArgs {
	action: "add";
	name?: string;
	schedule: string;
	prompt?: string;
	promptFile?: string;
	oneShot: boolean;
	model?: string;
	thinkingLevel?: ThinkingLevel;
	tools?: string[];
	cwd?: string;
	timeoutMs?: number;
}

export type CronCommand =
	| { action: "menu" }
	| { action: "list" }
	| { action: "help" }
	| AddCommandArgs
	| { action: "run"; target: string }
	| { action: "pause"; target: string }
	| { action: "resume"; target: string }
	| { action: "remove"; target: string }
	| { action: "stop"; target: string };

interface Token {
	value: string;
	quoted: boolean;
	start: number;
	end: number;
}

const VALID_THINKING: ReadonlySet<string> = new Set(THINKING_LEVELS);

function tokenize(input: string): ParseResult<Token[]> {
	const tokens: Token[] = [];
	let i = 0;

	while (i < input.length) {
		while (i < input.length && /\s/.test(input[i])) i++;
		if (i >= input.length) break;

		const start = i;
		let value = "";
		let quoted = false;

		if (input[i] === '"' || input[i] === "'") {
			const quoteChar = input[i];
			quoted = true;
			i++;
			let closed = false;
			while (i < input.length) {
				const ch = input[i];
				if (ch === "\\" && quoteChar === '"' && i + 1 < input.length) {
					value += input[i + 1];
					i += 2;
					continue;
				}
				if (ch === quoteChar) {
					closed = true;
					i++;
					break;
				}
				value += ch;
				i++;
			}
			if (!closed) {
				return { ok: false, error: `Unterminated ${quoteChar} quote in arguments.` };
			}
		} else {
			while (i < input.length && !/\s/.test(input[i])) {
				if (input[i] === "\\" && i + 1 < input.length) {
					value += input[i + 1];
					i += 2;
					continue;
				}
				value += input[i];
				i++;
			}
		}

		tokens.push({ value, quoted, start, end: i });
	}

	return { ok: true, value: tokens };
}

function parseAddArgs(rawArgs: string, tokens: Token[]): ParseResult<AddCommandArgs> {
	let index = 1;
	let name: string | undefined;
	let promptFile: string | undefined;
	let oneShot = false;
	let model: string | undefined;
	let thinkingLevel: ThinkingLevel | undefined;
	let tools: string[] | undefined;
	let cwd: string | undefined;
	let timeoutMs: number | undefined;

	const readFlagValue = (flag: string): ParseResult<string> => {
		const next = tokens[index + 1];
		if (!next) {
			return { ok: false, error: `Flag ${flag} requires a value.` };
		}
		index += 2;
		return { ok: true, value: next.value };
	};

	while (
		index < tokens.length &&
		!tokens[index].quoted &&
		(tokens[index].value.startsWith("--") || tokens[index].value === "-f")
	) {
		const flag = tokens[index].value;
		if (flag === "--") {
			index++;
			break;
		}
		if (flag === "--once") {
			oneShot = true;
			index++;
			continue;
		}
		if (flag === "--name") {
			const val = readFlagValue(flag);
			if (!val.ok) return val;
			name = val.value.trim();
			continue;
		}
		if (flag === "--prompt-file" || flag === "-f") {
			const val = readFlagValue(flag);
			if (!val.ok) return val;
			promptFile = val.value.trim();
			if (!promptFile) {
				return { ok: false, error: `Flag ${flag} requires a non-empty file path.` };
			}
			continue;
		}
		if (flag === "--model") {
			const val = readFlagValue(flag);
			if (!val.ok) return val;
			model = val.value.trim();
			continue;
		}
		if (flag === "--thinking") {
			const val = readFlagValue(flag);
			if (!val.ok) return val;
			if (!VALID_THINKING.has(val.value)) {
				return {
					ok: false,
					error: `Invalid thinking level "${val.value}". Allowed: ${THINKING_LEVELS.join(", ")}.`,
				};
			}
			thinkingLevel = val.value as ThinkingLevel;
			continue;
		}
		if (flag === "--tools") {
			const val = readFlagValue(flag);
			if (!val.ok) return val;
			tools = val.value
				.split(",")
				.map((item) => item.trim())
				.filter(Boolean);
			continue;
		}
		if (flag === "--cwd") {
			const val = readFlagValue(flag);
			if (!val.ok) return val;
			cwd = val.value.trim();
			continue;
		}
		if (flag === "--timeout") {
			const val = readFlagValue(flag);
			if (!val.ok) return val;
			const parsedTimeout = parseDurationMs(val.value);
			if (!parsedTimeout.ok) {
				return { ok: false, error: `Invalid --timeout: ${parsedTimeout.error}` };
			}
			timeoutMs = parsedTimeout.value;
			continue;
		}
		return { ok: false, error: `Unknown flag "${flag}".` };
	}

	if (index >= tokens.length) {
		return { ok: false, error: "Usage: /cron add [flags] <schedule> <prompt>" };
	}

	let scheduleRaw: string;
	let scheduleEndOffset: number;
	const firstToken = tokens[index];

	if (firstToken.quoted) {
		const parsed = parseSchedule(firstToken.value);
		if (!parsed.ok) return parsed;
		scheduleRaw = firstToken.value.trim();
		scheduleEndOffset = firstToken.end;
	} else if (firstToken.value.toLowerCase() === "@every") {
		const durationToken = tokens[index + 1];
		if (!durationToken) {
			return { ok: false, error: "Expected a duration after @every (for example: @every 5m)." };
		}
		const candidate = `@every ${durationToken.value}`;
		const parsed = parseSchedule(candidate);
		if (!parsed.ok) return parsed;
		scheduleRaw = candidate;
		scheduleEndOffset = durationToken.end;
	} else {
		const singleParsed = parseSchedule(firstToken.value);
		if (singleParsed.ok) {
			scheduleRaw = firstToken.value.trim();
			scheduleEndOffset = firstToken.end;
		} else if (index + 4 < tokens.length) {
			const fiveTokens = tokens.slice(index, index + 5);
			const candidate = fiveTokens.map((token) => token.value).join(" ");
			const cronParsed = parseSchedule(candidate);
			if (!cronParsed.ok) return cronParsed;
			scheduleRaw = candidate;
			scheduleEndOffset = fiveTokens[4].end;
		} else {
			return singleParsed;
		}
	}

	let prompt = rawArgs.slice(scheduleEndOffset).trim();
	if (
		prompt.length >= 2 &&
		((prompt.startsWith('"') && prompt.endsWith('"')) || (prompt.startsWith("'") && prompt.endsWith("'")))
	) {
		const promptTokens = tokenize(prompt);
		if (promptTokens.ok && promptTokens.value.length === 1 && promptTokens.value[0].quoted) {
			prompt = promptTokens.value[0].value.trim();
		}
	}

	if (!prompt && !promptFile) {
		return {
			ok: false,
			error: "Provide a prompt or --prompt-file <path>. Usage: /cron add [flags] <schedule> [prompt]",
		};
	}

	return {
		ok: true,
		value: {
			action: "add",
			name: name || undefined,
			schedule: scheduleRaw,
			prompt: prompt || undefined,
			promptFile: promptFile || undefined,
			oneShot,
			model: model || undefined,
			thinkingLevel,
			tools: tools && tools.length > 0 ? tools : undefined,
			cwd: cwd || undefined,
			timeoutMs,
		},
	};
}

export function parseCronCommand(rawArgs: string): ParseResult<CronCommand> {
	const trimmed = rawArgs.trim();
	if (!trimmed) {
		return { ok: true, value: { action: "menu" } };
	}

	const tokenized = tokenize(trimmed);
	if (!tokenized.ok) return tokenized;
	const tokens = tokenized.value;
	if (tokens.length === 0) {
		return { ok: true, value: { action: "menu" } };
	}

	const subcommand = tokens[0].value.toLowerCase();
	switch (subcommand) {
		case "list":
		case "ls":
			return { ok: true, value: { action: "list" } };
		case "help":
		case "-h":
		case "--help":
			return { ok: true, value: { action: "help" } };
		case "add":
			return parseAddArgs(trimmed, tokens);
		case "run":
		case "pause":
		case "resume":
		case "stop": {
			const target = trimmed.slice(tokens[0].end).trim();
			if (!target) {
				return { ok: false, error: `Usage: /cron ${subcommand} <task-id-or-name>` };
			}
			return { ok: true, value: { action: subcommand, target } };
		}
		case "remove":
		case "rm":
		case "delete": {
			const target = trimmed.slice(tokens[0].end).trim();
			if (!target) {
				return { ok: false, error: "Usage: /cron remove <task-id-or-name>" };
			}
			return { ok: true, value: { action: "remove", target } };
		}
		default:
			return {
				ok: false,
				error: `Unknown subcommand "${tokens[0].value}". Try: /cron list, add, run, pause, resume, remove, stop, help.`,
			};
	}
}

export const CRON_USAGE_TEXT = [
	"Usage:",
	"  /cron                              Open interactive task manager",
	"  /cron list                         List scheduled tasks",
	"  /cron add [flags] <schedule> [prompt]",
	"      Schedules: 30s | 5m | 2h | @every 5m | @hourly | @daily | \"*/15 * * * *\" | */15 * * * *",
	"      Flags: --name <name> --prompt-file|-f <path> --once --model <provider/id> --thinking <level> --tools <a,b> --cwd <dir> --timeout <dur>",
	"  /cron run <id-or-name>             Run a task immediately in an isolated context",
	"  /cron pause <id-or-name>           Pause a task",
	"  /cron resume <id-or-name>          Resume a paused task",
	"  /cron stop <id-or-name|all>        Abort running task(s)",
	"  /cron remove <id-or-name>          Delete a task",
].join("\n");
