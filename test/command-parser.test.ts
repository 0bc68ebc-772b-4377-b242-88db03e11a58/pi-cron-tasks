import assert from "node:assert/strict";
import test from "node:test";
import { parseCronCommand } from "../extensions/pi-cron-tasks/command-parser.ts";

test("parseCronCommand parses empty input as menu and simple subcommands", () => {
	assert.deepEqual(parseCronCommand(""), { ok: true, value: { action: "menu" } });
	assert.deepEqual(parseCronCommand("list"), { ok: true, value: { action: "list" } });
	assert.deepEqual(parseCronCommand("ls"), { ok: true, value: { action: "list" } });
	assert.deepEqual(parseCronCommand("help"), { ok: true, value: { action: "help" } });
	assert.deepEqual(parseCronCommand("run healthcheck"), { ok: true, value: { action: "run", target: "healthcheck" } });
	assert.deepEqual(parseCronCommand("rm task-1"), { ok: true, value: { action: "remove", target: "task-1" } });
});

test("parseCronCommand parses interval, @every, quoted cron, and unquoted 5-field cron", () => {
	const interval = parseCronCommand("add 5m Check git status and summarize");
	assert.equal(interval.ok, true);
	if (interval.ok && interval.value.action === "add") {
		assert.equal(interval.value.schedule, "5m");
		assert.equal(interval.value.prompt, "Check git status and summarize");
		assert.equal(interval.value.oneShot, false);
	}

	const atEvery = parseCronCommand("add @every 30s Check disk usage");
	assert.equal(atEvery.ok, true);
	if (atEvery.ok && atEvery.value.action === "add") {
		assert.equal(atEvery.value.schedule, "@every 30s");
		assert.equal(atEvery.value.prompt, "Check disk usage");
	}

	const quotedCron = parseCronCommand('add "*/15 * * * *" Run tests');
	assert.equal(quotedCron.ok, true);
	if (quotedCron.ok && quotedCron.value.action === "add") {
		assert.equal(quotedCron.value.schedule, "*/15 * * * *");
		assert.equal(quotedCron.value.prompt, "Run tests");
	}

	const unquotedCron = parseCronCommand("add */15 * * * * 检查测试是否通过");
	assert.equal(unquotedCron.ok, true);
	if (unquotedCron.ok && unquotedCron.value.action === "add") {
		assert.equal(unquotedCron.value.schedule, "*/15 * * * *");
		assert.equal(unquotedCron.value.prompt, "检查测试是否通过");
	}
});

test("parseCronCommand parses optional flags on add and preserves prompt quotes", () => {
	const parsed = parseCronCommand(
		'add --name build-watch --once --model openai/gpt-4o --thinking medium --tools read,bash --timeout 2m 10m Check "build.log" for errors',
	);
	assert.equal(parsed.ok, true);
	if (parsed.ok && parsed.value.action === "add") {
		assert.equal(parsed.value.name, "build-watch");
		assert.equal(parsed.value.oneShot, true);
		assert.equal(parsed.value.model, "openai/gpt-4o");
		assert.equal(parsed.value.thinkingLevel, "medium");
		assert.deepEqual(parsed.value.tools, ["read", "bash"]);
		assert.equal(parsed.value.timeoutMs, 120_000);
		assert.equal(parsed.value.schedule, "10m");
		assert.equal(parsed.value.prompt, 'Check "build.log" for errors');
	}
});

test("parseCronCommand parses --prompt-file and -f with optional inline prompt", () => {
	const fileOnly = parseCronCommand("add --prompt-file .pi/prompts/check.md 5m");
	assert.equal(fileOnly.ok, true);
	if (fileOnly.ok && fileOnly.value.action === "add") {
		assert.equal(fileOnly.value.promptFile, ".pi/prompts/check.md");
		assert.equal(fileOnly.value.prompt, undefined);
		assert.equal(fileOnly.value.schedule, "5m");
	}

	const shortWithExtra = parseCronCommand("add -f prompts/daily.md */15 * * * * Only report errors");
	assert.equal(shortWithExtra.ok, true);
	if (shortWithExtra.ok && shortWithExtra.value.action === "add") {
		assert.equal(shortWithExtra.value.promptFile, "prompts/daily.md");
		assert.equal(shortWithExtra.value.schedule, "*/15 * * * *");
		assert.equal(shortWithExtra.value.prompt, "Only report errors");
	}

	assert.equal(parseCronCommand("add --prompt-file").ok, false);
});

test("parseCronCommand rejects missing prompt, unknown flags, and invalid schedules", () => {
	assert.equal(parseCronCommand("add 5m").ok, false);
	assert.equal(parseCronCommand("add --bogus 5m hello").ok, false);
	assert.equal(parseCronCommand("add invalid-schedule hello").ok, false);
	assert.equal(parseCronCommand("run").ok, false);
	assert.equal(parseCronCommand("unknown").ok, false);
});
