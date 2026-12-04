export type ParseResult<T> = { ok: true; value: T } | { ok: false; error: string };

export interface CronField {
	readonly values: ReadonlySet<number>;
	readonly isWildcard: boolean;
}

export interface CronFields {
	readonly minute: CronField;
	readonly hour: CronField;
	readonly dayOfMonth: CronField;
	readonly month: CronField;
	readonly dayOfWeek: CronField;
}

export type ScheduleSpec =
	| { readonly kind: "interval"; readonly intervalMs: number; readonly raw: string }
	| { readonly kind: "cron"; readonly expression: string; readonly fields: CronFields; readonly raw: string };

const MIN_INTERVAL_MS = 1_000;
const MAX_INTERVAL_MS = 365 * 24 * 60 * 60 * 1_000;
const MAX_CRON_SEARCH_YEARS = 5;

const CRON_MACROS: Readonly<Record<string, string>> = {
	"@hourly": "0 * * * *",
	"@daily": "0 0 * * *",
	"@weekly": "0 0 * * 0",
	"@monthly": "0 0 1 * *",
	"@yearly": "0 0 1 1 *",
	"@annually": "0 0 1 1 *",
};

const UNIT_MS: Readonly<Record<string, number>> = {
	s: 1_000,
	m: 60_000,
	h: 3_600_000,
	d: 86_400_000,
};

export function parseDurationMs(raw: string): ParseResult<number> {
	const trimmed = raw.trim().toLowerCase();
	if (!trimmed) {
		return { ok: false, error: "Duration cannot be empty." };
	}
	const tokenPattern = /(\d+)([smhd])/g;
	let matchedLength = 0;
	let totalMs = 0;
	for (const match of trimmed.matchAll(tokenPattern)) {
		if (match.index !== matchedLength) {
			return { ok: false, error: `Invalid duration "${raw}". Use values like 30s, 5m, 1h30m, or 1d.` };
		}
		matchedLength += match[0].length;
		const amount = Number.parseInt(match[1], 10);
		const unit = UNIT_MS[match[2]];
		if (!Number.isSafeInteger(amount) || amount <= 0 || unit === undefined) {
			return { ok: false, error: `Invalid duration segment "${match[0]}" in "${raw}".` };
		}
		totalMs += amount * unit;
	}
	if (matchedLength !== trimmed.length || totalMs === 0) {
		return { ok: false, error: `Invalid duration "${raw}". Use values like 30s, 5m, 1h30m, or 1d.` };
	}
	if (totalMs < MIN_INTERVAL_MS || totalMs > MAX_INTERVAL_MS) {
		return { ok: false, error: `Duration "${raw}" must be between 1s and 365d.` };
	}
	return { ok: true, value: totalMs };
}

function parseIntegerStrict(raw: string): number | null {
	if (!/^\d+$/.test(raw)) return null;
	const value = Number.parseInt(raw, 10);
	return Number.isSafeInteger(value) ? value : null;
}

function parseCronField(
	raw: string,
	min: number,
	max: number,
	fieldName: string,
	normalizeValue?: (value: number) => number,
): ParseResult<CronField> {
	const trimmed = raw.trim();
	if (!trimmed) {
		return { ok: false, error: `Empty ${fieldName} field.` };
	}
	const isWildcard = trimmed === "*";
	const values = new Set<number>();

	for (const part of trimmed.split(",")) {
		if (!part) {
			return { ok: false, error: `Invalid ${fieldName} list "${raw}".` };
		}
		const slashParts = part.split("/");
		if (slashParts.length > 2) {
			return { ok: false, error: `Invalid step expression "${part}" in ${fieldName}.` };
		}
		const rangeExpr = slashParts[0];
		let step = 1;
		if (slashParts.length === 2) {
			const parsedStep = parseIntegerStrict(slashParts[1]);
			if (parsedStep === null || parsedStep <= 0) {
				return { ok: false, error: `Invalid step "${slashParts[1]}" in ${fieldName}.` };
			}
			step = parsedStep;
		}

		let rangeStart: number;
		let rangeEnd: number;
		if (rangeExpr === "*") {
			rangeStart = min;
			rangeEnd = max;
		} else if (rangeExpr.includes("-")) {
			const bounds = rangeExpr.split("-");
			if (bounds.length !== 2) {
				return { ok: false, error: `Invalid range "${rangeExpr}" in ${fieldName}.` };
			}
			const start = parseIntegerStrict(bounds[0]);
			const end = parseIntegerStrict(bounds[1]);
			if (start === null || end === null || start < min || end > max || start > end) {
				return { ok: false, error: `Range "${rangeExpr}" out of bounds (${min}-${max}) in ${fieldName}.` };
			}
			rangeStart = start;
			rangeEnd = end;
		} else {
			const single = parseIntegerStrict(rangeExpr);
			if (single === null || single < min || single > max) {
				return { ok: false, error: `Value "${rangeExpr}" out of bounds (${min}-${max}) in ${fieldName}.` };
			}
			rangeStart = single;
			rangeEnd = slashParts.length === 2 ? max : single;
		}

		for (let current = rangeStart; current <= rangeEnd; current += step) {
			values.add(normalizeValue ? normalizeValue(current) : current);
		}
	}

	if (values.size === 0) {
		return { ok: false, error: `No valid values in ${fieldName} field "${raw}".` };
	}

	return { ok: true, value: { values, isWildcard } };
}

function parseCronExpression(expression: string, raw: string): ParseResult<ScheduleSpec> {
	const parts = expression.trim().split(/\s+/);
	if (parts.length !== 5) {
		return {
			ok: false,
			error: `Cron expression "${raw}" must have 5 fields (minute hour day-of-month month day-of-week).`,
		};
	}

	const minute = parseCronField(parts[0], 0, 59, "minute");
	if (!minute.ok) return minute;
	const hour = parseCronField(parts[1], 0, 23, "hour");
	if (!hour.ok) return hour;
	const dayOfMonth = parseCronField(parts[2], 1, 31, "day-of-month");
	if (!dayOfMonth.ok) return dayOfMonth;
	const month = parseCronField(parts[3], 1, 12, "month");
	if (!month.ok) return month;
	const dayOfWeek = parseCronField(parts[4], 0, 7, "day-of-week", (value) => (value === 7 ? 0 : value));
	if (!dayOfWeek.ok) return dayOfWeek;

	const fields: CronFields = {
		minute: minute.value,
		hour: hour.value,
		dayOfMonth: dayOfMonth.value,
		month: month.value,
		dayOfWeek: dayOfWeek.value,
	};

	const spec: ScheduleSpec = {
		kind: "cron",
		expression: parts.join(" "),
		fields,
		raw,
	};

	if (computeNextRunAt(spec, Date.now()) === null) {
		return { ok: false, error: `Cron expression "${raw}" never matches a valid calendar date.` };
	}

	return { ok: true, value: spec };
}

export function parseSchedule(raw: string): ParseResult<ScheduleSpec> {
	const trimmed = raw.trim();
	if (!trimmed) {
		return { ok: false, error: "Schedule cannot be empty." };
	}

	const lower = trimmed.toLowerCase();
	if (lower.startsWith("@every ")) {
		const durationPart = trimmed.slice(7).trim();
		const parsed = parseDurationMs(durationPart);
		if (!parsed.ok) return parsed;
		return { ok: true, value: { kind: "interval", intervalMs: parsed.value, raw: trimmed } };
	}

	const macro = CRON_MACROS[lower];
	if (macro) {
		return parseCronExpression(macro, trimmed);
	}

	if (!/\s/.test(trimmed)) {
		const duration = parseDurationMs(trimmed);
		if (duration.ok) {
			return { ok: true, value: { kind: "interval", intervalMs: duration.value, raw: trimmed } };
		}
	}

	return parseCronExpression(trimmed, trimmed);
}

function matchesCronDay(fields: CronFields, dayOfMonth: number, dayOfWeek: number): boolean {
	const domMatches = fields.dayOfMonth.values.has(dayOfMonth);
	const dowMatches = fields.dayOfWeek.values.has(dayOfWeek);
	if (!fields.dayOfMonth.isWildcard && !fields.dayOfWeek.isWildcard) {
		return domMatches || dowMatches;
	}
	return domMatches && dowMatches;
}

export function computeNextRunAt(spec: ScheduleSpec, afterMs: number): number | null {
	if (spec.kind === "interval") {
		return afterMs + spec.intervalMs;
	}

	const { fields } = spec;
	const candidate = new Date(Math.floor(afterMs / 60_000) * 60_000 + 60_000);
	const maxYear = candidate.getFullYear() + MAX_CRON_SEARCH_YEARS;

	while (candidate.getFullYear() <= maxYear) {
		const month = candidate.getMonth() + 1;
		if (!fields.month.values.has(month)) {
			candidate.setMonth(candidate.getMonth() + 1, 1);
			candidate.setHours(0, 0, 0, 0);
			continue;
		}

		if (!matchesCronDay(fields, candidate.getDate(), candidate.getDay())) {
			candidate.setDate(candidate.getDate() + 1);
			candidate.setHours(0, 0, 0, 0);
			continue;
		}

		if (!fields.hour.values.has(candidate.getHours())) {
			candidate.setHours(candidate.getHours() + 1, 0, 0, 0);
			continue;
		}

		if (!fields.minute.values.has(candidate.getMinutes())) {
			candidate.setMinutes(candidate.getMinutes() + 1, 0, 0);
			continue;
		}

		return candidate.getTime();
	}

	return null;
}

export function formatDuration(ms: number): string {
	const clamped = Math.max(0, Math.round(ms));
	if (clamped < 1_000) return `${clamped}ms`;
	const totalSeconds = Math.floor(clamped / 1_000);
	if (totalSeconds < 60) return `${totalSeconds}s`;
	const totalMinutes = Math.floor(totalSeconds / 60);
	const remSeconds = totalSeconds % 60;
	if (totalMinutes < 60) {
		return remSeconds > 0 ? `${totalMinutes}m${remSeconds}s` : `${totalMinutes}m`;
	}
	const totalHours = Math.floor(totalMinutes / 60);
	const remMinutes = totalMinutes % 60;
	if (totalHours < 24) {
		return remMinutes > 0 ? `${totalHours}h${remMinutes}m` : `${totalHours}h`;
	}
	const days = Math.floor(totalHours / 24);
	const remHours = totalHours % 24;
	return remHours > 0 ? `${days}d${remHours}h` : `${days}d`;
}

export function formatCountdown(targetMs: number, nowMs: number): string {
	const diff = targetMs - nowMs;
	if (diff <= 0) return "now";
	return `in ${formatDuration(diff)}`;
}
