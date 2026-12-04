import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import test from "node:test";
import { buildPiArgs, runIsolatedPiTask } from "../extensions/pi-cron-tasks/runner.ts";
import {
	asTaskId,
	CRON_WORKER_ENV_VAR,
	type RunProgress,
	type ScheduledTask,
	type TaskRunDefaults,
} from "../extensions/pi-cron-tasks/types.ts";

function makeTask(overrides: Partial<ScheduledTask> = {}): ScheduledTask {
	return {
		id: asTaskId("t-1"),
		name: "check",
		schedule: "5m",
		prompt: "Say hello",
		enabled: true,
		oneShot: false,
		createdAt: "2026-05-10T00:00:00.000Z",
		runCount: 0,
		...overrides,
	};
}

function makeDefaults(overrides: Partial<TaskRunDefaults> = {}): TaskRunDefaults {
	return {
		cwd: process.cwd(),
		model: "anthropic/claude-sonnet-4-5",
		thinkingLevel: "medium",
		isProjectTrusted: true,
		defaultTimeoutMs: 10_000,
		...overrides,
	};
}

test("buildPiArgs constructs isolated pi flags and protects leading-dash prompts", () => {
	const args = buildPiArgs(
		makeTask({ prompt: "- summarize changes", tools: ["read", "bash"] }),
		makeDefaults({ isProjectTrusted: false }),
	);
	assert.deepEqual(args, [
		"--mode",
		"json",
		"-p",
		"--no-session",
		"--model",
		"anthropic/claude-sonnet-4-5",
		"--thinking",
		"medium",
		"--tools",
		"read,bash",
		"--no-approve",
		"--",
		"- summarize changes",
	]);
});

test("runIsolatedPiTask collects full run timeline, streaming progress, usage, and sets PI_CRON_WORKER=1", async () => {
	const progressUpdates: RunProgress[] = [];
	const script = `
		if (process.env.${CRON_WORKER_ENV_VAR} !== "1") {
			process.stderr.write("missing worker guard");
			process.exit(2);
		}
		console.log(JSON.stringify({ type: "turn_start" }));
		console.log(JSON.stringify({ type: "message_update", assistantMessageEvent: { type: "thinking_delta", delta: "Inspecting git state" } }));
		console.log(JSON.stringify({ type: "tool_execution_start", toolCallId: "tc-1", toolName: "bash", args: { command: "git status -s" } }));
		console.log(JSON.stringify({ type: "tool_execution_update", toolCallId: "tc-1", toolName: "bash", args: {}, partialResult: { content: [{ type: "text", text: "M src/index.ts" }] } }));
		console.log(JSON.stringify({ type: "tool_execution_end", toolCallId: "tc-1", toolName: "bash", result: { content: [{ type: "text", text: "clean" }] }, isError: false, durationMs: 180 }));
		console.log(JSON.stringify({ type: "auto_retry_start", attempt: 1, maxAttempts: 3, delayMs: 500, errorMessage: "rate limited" }));
		console.log(JSON.stringify({ type: "turn_start" }));
		console.log(JSON.stringify({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "Repository is clean." } }));
		console.log(JSON.stringify({
			type: "message_end",
			message: {
				role: "assistant",
				provider: "openai",
				model: "gpt-4o",
				stopReason: "stop",
				content: [{ type: "text", text: "Repository is clean." }],
				usage: {
					input: 120,
					output: 30,
					cacheRead: 10,
					cacheWrite: 0,
					totalTokens: 160,
					cost: { input: 0.001, output: 0.002, cacheRead: 0, cacheWrite: 0, total: 0.003 }
				}
			}
		}));
	`;

	const controller = new AbortController();
	const result = await runIsolatedPiTask(
		{
			runId: "run-1",
			task: makeTask(),
			trigger: "manual",
			defaults: makeDefaults(),
			signal: controller.signal,
			onProgress: (progress) => progressUpdates.push(progress),
		},
		{
			resolveInvocation: () => ({ command: process.execPath, args: ["-e", script] }),
		},
	);

	assert.equal(result.status, "completed");
	assert.equal(result.output, "Repository is clean.");
	assert.equal(result.turns, 1);
	assert.equal(result.provider, "openai");
	assert.equal(result.model, "gpt-4o");
	assert.deepEqual(result.steps, [
		{ kind: "tool", name: "bash", summary: "git status -s", status: "ok", durationMs: 180, outputPreview: undefined },
		{ kind: "retry", attempt: 1, maxAttempts: 3, reason: "rate limited" },
	]);
	assert.equal(result.usage?.totalTokens, 160);
	assert.equal(result.usage?.cost.total, 0.003);
	assert.ok(progressUpdates.some((item) => item.streamingPreview === "think: Inspecting git state"));
	assert.ok(
		progressUpdates.some((item) =>
			item.steps.some((step) => step.kind === "tool" && step.status === "running" && step.outputPreview === "M src/index.ts"),
		),
	);
	assert.ok(progressUpdates.some((item) => item.turn === 2 && item.streamingPreview === "Repository is clean."));
});

test("runIsolatedPiTask enforces per-run timeout and marks status as timeout", async () => {
	const controller = new AbortController();
	const result = await runIsolatedPiTask(
		{
			runId: "run-timeout",
			task: makeTask({ timeoutMs: 80 }),
			trigger: "schedule",
			defaults: makeDefaults(),
			signal: controller.signal,
			onProgress: () => {},
		},
		{
			resolveInvocation: () => ({ command: process.execPath, args: ["-e", "setTimeout(() => {}, 5000)"] }),
			killGraceMs: 50,
		},
	);

	assert.equal(result.status, "timeout");
	assert.match(result.errorMessage ?? "", /timed out/i);
});

test("runIsolatedPiTask aborts child process when signal fires", async () => {
	const controller = new AbortController();
	setTimeout(() => controller.abort(), 60);

	const result = await runIsolatedPiTask(
		{
			runId: "run-abort",
			task: makeTask(),
			trigger: "schedule",
			defaults: makeDefaults(),
			signal: controller.signal,
			onProgress: () => {},
		},
		{
			resolveInvocation: () => ({ command: process.execPath, args: ["-e", "setTimeout(() => {}, 5000)"] }),
			killGraceMs: 50,
		},
	);

	assert.equal(result.status, "aborted");
});

test("runIsolatedPiTask reads latest promptFile contents on each run and fails cleanly if deleted", async () => {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "pi-cron-runner-pfile-"));
	try {
		const promptPath = path.join(dir, "check.md");
		await fs.writeFile(promptPath, "Version 1 prompt", "utf-8");

		const receivedPrompts: string[] = [];
		const runOnce = async (inlinePrompt?: string) =>
			runIsolatedPiTask(
				{
					runId: "run-pfile",
					task: makeTask({ prompt: inlinePrompt, promptFile: "check.md" }),
					trigger: "manual",
					defaults: makeDefaults({ cwd: dir }),
					signal: new AbortController().signal,
					onProgress: () => {},
				},
				{
					resolveInvocation: (args) => {
						receivedPrompts.push(args.at(-1) ?? "");
						return {
							command: process.execPath,
							args: [
								"-e",
								`console.log(JSON.stringify({ type: "message_end", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "ok" }] } }))`,
							],
						};
					},
				},
			);

		const first = await runOnce("Extra inline note");
		assert.equal(first.status, "completed");
		assert.equal(first.promptFile, "check.md");
		assert.equal(first.prompt, "Version 1 prompt\n\nExtra inline note");
		assert.equal(receivedPrompts[0], "Version 1 prompt\n\nExtra inline note");

		await fs.writeFile(promptPath, "Version 2 updated prompt", "utf-8");
		const second = await runOnce();
		assert.equal(second.status, "completed");
		assert.equal(second.prompt, "Version 2 updated prompt");
		assert.equal(receivedPrompts[1], "Version 2 updated prompt");

		await fs.unlink(promptPath);
		const third = await runOnce();
		assert.equal(third.status, "failed");
		assert.equal(third.promptFile, "check.md");
		assert.match(third.errorMessage ?? "", /not found/i);
		assert.equal(receivedPrompts.length, 2);
	} finally {
		await fs.rm(dir, { recursive: true, force: true });
	}
});

test("runIsolatedPiTask reports failure with stderr on non-zero exit", async () => {
	const controller = new AbortController();
	const result = await runIsolatedPiTask(
		{
			runId: "run-fail",
			task: makeTask(),
			trigger: "schedule",
			defaults: makeDefaults(),
			signal: controller.signal,
			onProgress: () => {},
		},
		{
			resolveInvocation: () => ({
				command: process.execPath,
				args: ["-e", 'process.stderr.write("auth missing"); process.exit(1);'],
			}),
		},
	);

	assert.equal(result.status, "failed");
	assert.equal(result.errorMessage, "auth missing");
});
