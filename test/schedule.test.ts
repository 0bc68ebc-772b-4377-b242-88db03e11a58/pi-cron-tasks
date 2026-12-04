import assert from "node:assert/strict";
import test from "node:test";
import { computeNextRunAt, formatDuration, parseDurationMs, parseSchedule } from "../extensions/pi-cron-tasks/schedule.ts";

test("parseDurationMs parses simple and compound durations", () => {
	assert.deepEqual(parseDurationMs("30s"), { ok: true, value: 30_000 });
	assert.deepEqual(parseDurationMs("5m"), { ok: true, value: 300_000 });
	assert.deepEqual(parseDurationMs("1h30m"), { ok: true, value: 5_400_000 });
	assert.deepEqual(parseDurationMs("1d2h"), { ok: true, value: 93_600_000 });
});

test("parseDurationMs rejects invalid or zero durations", () => {
	assert.equal(parseDurationMs("").ok, false);
	assert.equal(parseDurationMs("0s").ok, false);
	assert.equal(parseDurationMs("abc").ok, false);
	assert.equal(parseDurationMs("5x").ok, false);
});

test("parseSchedule handles interval shorthand and @every syntax", () => {
	const simple = parseSchedule("15m");
	assert.equal(simple.ok, true);
	if (simple.ok) {
		assert.equal(simple.value.kind, "interval");
		if (simple.value.kind === "interval") {
			assert.equal(simple.value.intervalMs, 900_000);
		}
	}

	const atEvery = parseSchedule("@every 45s");
	assert.equal(atEvery.ok, true);
	if (atEvery.ok && atEvery.value.kind === "interval") {
		assert.equal(atEvery.value.intervalMs, 45_000);
	}
});

test("computeNextRunAt computes next cron match across minute, hour, and day boundaries", () => {
	const parsed = parseSchedule("*/15 9-10 * * *");
	assert.equal(parsed.ok, true);
	if (!parsed.ok) return;

	const start = new Date(2026, 4, 10, 8, 50, 30).getTime();
	const first = computeNextRunAt(parsed.value, start);
	assert.equal(first, new Date(2026, 4, 10, 9, 0, 0).getTime());

	const second = computeNextRunAt(parsed.value, first!);
	assert.equal(second, new Date(2026, 4, 10, 9, 15, 0).getTime());

	const endOfWindow = new Date(2026, 4, 10, 10, 45, 0).getTime();
	const nextDay = computeNextRunAt(parsed.value, endOfWindow);
	assert.equal(nextDay, new Date(2026, 4, 11, 9, 0, 0).getTime());
});

test("computeNextRunAt supports day-of-week 7 as Sunday and OR semantics when both dom and dow are restricted", () => {
	const sunday = parseSchedule("0 12 * * 7");
	assert.equal(sunday.ok, true);
	if (!sunday.ok) return;

	const saturday = new Date(2026, 4, 9, 13, 0, 0).getTime();
	const nextSunday = computeNextRunAt(sunday.value, saturday);
	assert.equal(nextSunday, new Date(2026, 4, 10, 12, 0, 0).getTime());

	const domOrDow = parseSchedule("0 8 15 * 1");
	assert.equal(domOrDow.ok, true);
	if (!domOrDow.ok) return;

	const beforeMonday = new Date(2026, 4, 10, 12, 0, 0).getTime();
	const nextMatch = computeNextRunAt(domOrDow.value, beforeMonday);
	assert.equal(nextMatch, new Date(2026, 4, 11, 8, 0, 0).getTime());
});

test("parseSchedule supports cron macros and rejects impossible dates like Feb 31", () => {
	const hourly = parseSchedule("@hourly");
	assert.equal(hourly.ok, true);
	if (hourly.ok) {
		const after = new Date(2026, 4, 10, 14, 10, 0).getTime();
		assert.equal(computeNextRunAt(hourly.value, after), new Date(2026, 4, 10, 15, 0, 0).getTime());
	}

	const impossible = parseSchedule("0 0 31 2 *");
	assert.equal(impossible.ok, false);
});

test("computeNextRunAt finds leap-year Feb 29", () => {
	const leap = parseSchedule("0 0 29 2 *");
	assert.equal(leap.ok, true);
	if (!leap.ok) return;

	const after = new Date(2026, 2, 1, 0, 0, 0).getTime();
	const next = computeNextRunAt(leap.value, after);
	assert.equal(next, new Date(2028, 1, 29, 0, 0, 0).getTime());
});

test("formatDuration formats readable compact units", () => {
	assert.equal(formatDuration(500), "500ms");
	assert.equal(formatDuration(45_000), "45s");
	assert.equal(formatDuration(125_000), "2m5s");
	assert.equal(formatDuration(3_600_000), "1h");
	assert.equal(formatDuration(90_000_000), "1d1h");
});
