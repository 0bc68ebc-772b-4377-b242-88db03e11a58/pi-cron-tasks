import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import test from "node:test";
import { CronScheduler } from "../extensions/pi-cron-tasks/scheduler.ts";
import { TaskStore } from "../extensions/pi-cron-tasks/store.ts";
import type { CronRunEntryData, TaskRunDefaults, TaskRunRequest } from "../extensions/pi-cron-tasks/types.ts";

function makeDefaults(): TaskRunDefaults {
	return {
		cwd: process.cwd(),
		isProjectTrusted: true,
		defaultTimeoutMs: 5_000,
	};
}

function makeCompletedEntry(request: TaskRunRequest, output = "ok"): CronRunEntryData {
	const now = new Date().toISOString();
	return {
		runId: request.runId,
		taskId: request.task.id,
		taskName: request.task.name,
		schedule: request.task.schedule,
		prompt: request.task.prompt ?? "",
		promptFile: request.task.promptFile,
		trigger: request.trigger,
		status: "completed",
		startedAt: now,
		finishedAt: now,
		durationMs: 12,
		output,
		steps: [],
		turns: 1,
	};
}

test("CronScheduler runs scheduled oneShot task automatically, disables it, and persists state", async () => {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "pi-cron-sched-"));
	try {
		const store = new TaskStore(path.join(dir, "cron-tasks.json"));
		const completed: CronRunEntryData[] = [];

		let resolveDone!: () => void;
		const done = new Promise<void>((resolve) => {
			resolveDone = resolve;
		});

		const scheduler = new CronScheduler({
			store,
			runner: async (request) => makeCompletedEntry(request, "scheduled output"),
			callbacks: {
				getDefaults: makeDefaults,
				onStateChange: () => {},
				onRunComplete: (entry) => {
					completed.push(entry);
					resolveDone();
				},
			},
		});

		scheduler.start([]);
		const added = await scheduler.addTask({
			name: "quick-check",
			schedule: "1s",
			prompt: "Check once",
			oneShot: true,
		});
		assert.equal(added.ok, true);

		await done;
		assert.equal(completed.length, 1);
		assert.equal(completed[0].trigger, "schedule");
		assert.equal(completed[0].output, "scheduled output");

		const snapshots = scheduler.getSnapshots();
		assert.equal(snapshots.length, 1);
		assert.equal(snapshots[0].task.enabled, false);
		assert.equal(snapshots[0].task.runCount, 1);
		assert.equal(snapshots[0].runtime.phase, "disabled");

		const persisted = await store.load();
		assert.equal(persisted.tasks.length, 1);
		assert.equal(persisted.tasks[0].enabled, false);
		assert.equal(persisted.tasks[0].runCount, 1);

		scheduler.stop();
	} finally {
		await fs.rm(dir, { recursive: true, force: true });
	}
});

test("CronScheduler prevents concurrent overlap on the same task and supports stop()", async () => {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "pi-cron-overlap-"));
	try {
		const store = new TaskStore(path.join(dir, "cron-tasks.json"));
		let runCalls = 0;
		let abortedSignalSeen = false;
		let releaseRun!: () => void;

		const scheduler = new CronScheduler({
			store,
			runner: async (request) => {
				runCalls += 1;
				return new Promise<CronRunEntryData>((resolve) => {
					const finish = () => resolve(makeCompletedEntry(request, "finished"));
					releaseRun = finish;
					request.signal.addEventListener("abort", () => {
						abortedSignalSeen = true;
						resolve({
							...makeCompletedEntry(request, ""),
							status: "aborted",
							errorMessage: "aborted",
						});
					});
				});
			},
			callbacks: {
				getDefaults: makeDefaults,
				onStateChange: () => {},
				onRunComplete: () => {},
			},
		});

		scheduler.start([]);
		const added = await scheduler.addTask({
			name: "long-job",
			schedule: "5m",
			prompt: "Slow task",
		});
		assert.equal(added.ok, true);

		const firstTrigger = scheduler.triggerNow("long-job");
		assert.equal(firstTrigger.ok, true);

		const secondTrigger = scheduler.triggerNow("long-job");
		assert.equal(secondTrigger.ok, false);
		assert.equal(runCalls, 1);

		scheduler.stop();
		scheduler.stop();
		assert.equal(abortedSignalSeen, true);

		if (firstTrigger.ok) {
			const entry = await firstTrigger.value;
			assert.equal(entry.status, "aborted");
		}
		releaseRun?.();
	} finally {
		await fs.rm(dir, { recursive: true, force: true });
	}
});

test("CronScheduler requires promptFile to exist and be non-empty when adding a task", async () => {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "pi-cron-pfile-"));
	try {
		const store = new TaskStore(path.join(dir, "cron-tasks.json"));
		const scheduler = new CronScheduler({
			store,
			runner: async (request) => makeCompletedEntry(request),
			callbacks: {
				getDefaults: () => ({ ...makeDefaults(), cwd: dir }),
				onStateChange: () => {},
				onRunComplete: () => {},
			},
		});

		scheduler.start([]);

		const missing = await scheduler.addTask({ schedule: "5m", promptFile: "prompts/missing.md" });
		assert.equal(missing.ok, false);
		if (!missing.ok) assert.match(missing.error, /not found/i);

		const promptsDir = path.join(dir, "prompts");
		await fs.mkdir(promptsDir, { recursive: true });
		const asDir = await scheduler.addTask({ schedule: "5m", promptFile: "prompts" });
		assert.equal(asDir.ok, false);
		if (!asDir.ok) assert.match(asDir.error, /not a file/i);

		const emptyPath = path.join(promptsDir, "empty.md");
		await fs.writeFile(emptyPath, "   \n", "utf-8");
		const emptyRes = await scheduler.addTask({ schedule: "5m", promptFile: "prompts/empty.md" });
		assert.equal(emptyRes.ok, false);
		if (!emptyRes.ok) assert.match(emptyRes.error, /empty/i);

		const validPath = path.join(promptsDir, "daily-audit.md");
		await fs.writeFile(validPath, "Audit dependencies and report issues.", "utf-8");
		const added = await scheduler.addTask({ schedule: "5m", promptFile: "prompts/daily-audit.md" });
		assert.equal(added.ok, true);
		if (added.ok) {
			assert.equal(added.value.name, "daily-audit");
			assert.equal(added.value.promptFile, "prompts/daily-audit.md");
			assert.equal(added.value.prompt, undefined);
		}

		scheduler.stop();
	} finally {
		await fs.rm(dir, { recursive: true, force: true });
	}
});

test("CronScheduler supports pause, resume, remove, and idempotent state transitions", async () => {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "pi-cron-crud-"));
	try {
		const store = new TaskStore(path.join(dir, "cron-tasks.json"));
		const scheduler = new CronScheduler({
			store,
			runner: async (request) => makeCompletedEntry(request),
			callbacks: {
				getDefaults: makeDefaults,
				onStateChange: () => {},
				onRunComplete: () => {},
			},
		});

		scheduler.start([]);
		const added = await scheduler.addTask({ name: "daily", schedule: "@daily", prompt: "Summarize day" });
		assert.equal(added.ok, true);
		assert.equal(scheduler.getSnapshots()[0].runtime.phase, "scheduled");

		const paused = await scheduler.pauseTask("daily");
		assert.equal(paused.ok, true);
		assert.equal(scheduler.getSnapshots()[0].runtime.phase, "disabled");

		const resumed = await scheduler.resumeTask("daily");
		assert.equal(resumed.ok, true);
		assert.equal(scheduler.getSnapshots()[0].runtime.phase, "scheduled");

		const removed = await scheduler.removeTask("daily");
		assert.equal(removed.ok, true);
		assert.equal(scheduler.getSnapshots().length, 0);

		const loaded = await store.load();
		assert.equal(loaded.tasks.length, 0);

		scheduler.stop();
	} finally {
		await fs.rm(dir, { recursive: true, force: true });
	}
});
