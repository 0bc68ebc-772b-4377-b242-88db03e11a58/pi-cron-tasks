import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import test from "node:test";
import {
	formatCronStatusLine,
	formatLiveWidgetLines,
	formatRunStepLines,
	formatStatusBadge,
	formatTaskListText,
	formatUsage,
	type TextStyler,
} from "../extensions/pi-cron-tasks/format.ts";
import { asTaskId, type RunStatus, type RunStep, type TaskSnapshot } from "../extensions/pi-cron-tasks/types.ts";

const plainStyler: TextStyler = {
	fg: (_color, text) => text,
};

function isPureAscii(text: string): boolean {
	for (let i = 0; i < text.length; i++) {
		if (text.charCodeAt(i) > 127) return false;
	}
	return true;
}

function collectTsFiles(dir: string): string[] {
	const results: string[] = [];
	for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
		const fullPath = path.join(dir, entry.name);
		if (entry.isDirectory()) {
			results.push(...collectTsFiles(fullPath));
		} else if (entry.name.endsWith(".ts")) {
			results.push(fullPath);
		}
	}
	return results;
}

test("all source files in extensions/ use pure ASCII characters only", () => {
	const root = path.resolve(process.cwd(), "extensions");
	const files = collectTsFiles(root);
	assert.ok(files.length > 0, "Expected extension TypeScript files under extensions/");
	for (const filePath of files) {
		const content = fs.readFileSync(filePath, "utf-8");
		const rel = path.relative(process.cwd(), filePath);
		assert.equal(isPureAscii(content), true, `Non-ASCII character found in ${rel}`);
	}
});

test("TUI status, widget, badges, usage, and task list render with pure ASCII", () => {
	const now = 1_700_000_010_000;
	const runningSnapshot: TaskSnapshot = {
		task: {
			id: asTaskId("abc123"),
			name: "git-check",
			schedule: "5m",
			promptFile: "prompts/check.md",
			enabled: true,
			oneShot: false,
			createdAt: "2026-05-10T10:00:00.000Z",
			lastStatus: "completed",
			runCount: 2,
		},
		runtime: {
			phase: "running",
			runId: "r1",
			startedAt: now - 12_000,
			trigger: "schedule",
			progress: {
				turn: 2,
				phase: "tool",
				steps: [
					{ kind: "tool", name: "bash", summary: "git status -s", status: "ok", durationMs: 180 },
					{ kind: "tool", name: "read", summary: "package.json", status: "ok", durationMs: 12 },
					{
						kind: "tool",
						name: "bash",
						summary: "npm test",
						status: "running",
						outputPreview: "running 29 tests...",
					},
				],
			},
		},
	};

	const statusLine = formatCronStatusLine([runningSnapshot], now);
	assert.equal(statusLine, "cron: running git-check (12s)");
	assert.equal(isPureAscii(statusLine!), true);

	const widgetLines = formatLiveWidgetLines([runningSnapshot], now, plainStyler);
	assert.deepEqual(widgetLines, [
		"[RUN] [cron] git-check (12s | turn 2)",
		"  [OK] bash: git status -s (180ms)",
		"  [OK] read: package.json (12ms)",
		"  [..] bash: npm test",
		"    > running 29 tests...",
	]);
	assert.equal(widgetLines!.every(isPureAscii), true);

	const retryStep: RunStep = { kind: "retry", attempt: 1, maxAttempts: 3, reason: "429 rate limit" };
	assert.deepEqual(formatRunStepLines(retryStep, plainStyler), ["  [RETRY] attempt 1/3: 429 rate limit"]);

	const listText = formatTaskListText([runningSnapshot], now);
	assert.equal(isPureAscii(listText), true);
	assert.match(listText, /file: prompts\/check\.md/);
	assert.match(listText, /\| last: completed \| runs: 2/);

	const statuses: RunStatus[] = ["completed", "failed", "timeout", "aborted"];
	assert.deepEqual(
		statuses.map((status) => formatStatusBadge(status, plainStyler)),
		["[OK]", "[ERR]", "[TIMEOUT]", "[ABORT]"],
	);

	const usageText = formatUsage(
		{
			input: 120,
			output: 40,
			cacheRead: 10,
			cacheWrite: 0,
			totalTokens: 170,
			cost: { input: 0.001, output: 0.001, cacheRead: 0, cacheWrite: 0, total: 0.002 },
		},
		1,
		"gpt-4o",
	);
	assert.equal(usageText, "1 turn | in:120 | out:40 | cache:10 | $0.0020 | gpt-4o");
	assert.equal(isPureAscii(usageText), true);
});
