import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import test from "node:test";
import { TaskStore } from "../extensions/pi-cron-tasks/store.ts";
import { asTaskId, type ScheduledTask } from "../extensions/pi-cron-tasks/types.ts";

function makeTask(overrides: Partial<ScheduledTask> = {}): ScheduledTask {
	return {
		id: asTaskId("task-1"),
		name: "git-status",
		schedule: "5m",
		prompt: "Summarize git status",
		enabled: true,
		oneShot: false,
		createdAt: "2026-05-10T10:00:00.000Z",
		runCount: 0,
		...overrides,
	};
}

test("TaskStore loads empty list when file does not exist and persists atomically", async () => {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "pi-cron-store-"));
	try {
		const filePath = path.join(dir, ".pi", "cron-tasks.json");
		const store = new TaskStore(filePath);

		assert.equal(await store.exists(), false);
		assert.deepEqual(await store.load(), { tasks: [], warnings: [] });

		const task = makeTask({ tools: ["read", "bash"], thinkingLevel: "low" });
		await store.save([task]);
		assert.equal(await store.exists(), true);

		const loaded = await store.load();
		assert.equal(loaded.warnings.length, 0);
		assert.deepEqual(loaded.tasks, [task]);

		const files = await fs.readdir(path.dirname(filePath));
		assert.deepEqual(files, ["cron-tasks.json"]);
	} finally {
		await fs.rm(dir, { recursive: true, force: true });
	}
});

test("TaskStore filters invalid entries at boundary and reports warnings without losing valid tasks", async () => {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "pi-cron-store-"));
	try {
		const filePath = path.join(dir, "cron-tasks.json");
		await fs.writeFile(
			filePath,
			JSON.stringify({
				version: 1,
				tasks: [
					makeTask({ id: asTaskId("valid-1"), name: "good" }),
					{ id: "bad-schedule", name: "broken", schedule: "not a schedule", prompt: "hi" },
					{ id: "valid-1", name: "duplicate", schedule: "5m", prompt: "dup" },
					"not-an-object",
				],
			}),
			"utf-8",
		);

		const store = new TaskStore(filePath);
		const loaded = await store.load();
		assert.equal(loaded.tasks.length, 1);
		assert.equal(loaded.tasks[0].id, "valid-1");
		assert.equal(loaded.warnings.length, 3);
	} finally {
		await fs.rm(dir, { recursive: true, force: true });
	}
});

test("TaskStore supports promptFile-only tasks and skips entries missing both prompt and promptFile", async () => {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "pi-cron-store-file-"));
	try {
		const filePath = path.join(dir, "cron-tasks.json");
		const store = new TaskStore(filePath);
		const fileTask: ScheduledTask = {
			id: asTaskId("file-1"),
			name: "daily-check",
			schedule: "@daily",
			promptFile: "prompts/daily.md",
			enabled: true,
			oneShot: false,
			createdAt: "2026-05-10T10:00:00.000Z",
			runCount: 0,
		};

		await store.save([fileTask]);
		const loaded = await store.load();
		assert.equal(loaded.warnings.length, 0);
		assert.deepEqual(loaded.tasks, [fileTask]);

		await fs.writeFile(
			filePath,
			JSON.stringify({
				version: 1,
				tasks: [{ id: "empty-1", name: "empty", schedule: "5m" }],
			}),
			"utf-8",
		);
		const invalidLoaded = await store.load();
		assert.equal(invalidLoaded.tasks.length, 0);
		assert.equal(invalidLoaded.warnings.length, 1);
	} finally {
		await fs.rm(dir, { recursive: true, force: true });
	}
});

test("TaskStore serializes concurrent saves so the latest snapshot wins without corruption", async () => {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "pi-cron-store-"));
	try {
		const filePath = path.join(dir, "cron-tasks.json");
		const store = new TaskStore(filePath);

		await Promise.all([
			store.save([makeTask({ id: asTaskId("a"), runCount: 1 })]),
			store.save([makeTask({ id: asTaskId("a"), runCount: 2 })]),
			store.save([makeTask({ id: asTaskId("a"), runCount: 3 })]),
		]);

		const loaded = await store.load();
		assert.equal(loaded.tasks.length, 1);
		assert.equal(loaded.tasks[0].runCount, 3);
	} finally {
		await fs.rm(dir, { recursive: true, force: true });
	}
});
