// A port of the part of croniter 7.0.0 (Django's cron library, through procrastinate) that Django's schedules use:
// croniter._expand for unix expressions, and the due rule of backend/task/src/schedule.py. Errors carry croniter's
// messages, which the schedule API returns. schedule-fixtures.json holds croniter's own answers for both halves;
// scripts/record-schedule-fixtures.py records them.

const RANGES = [
	[0, 59],
	[0, 23],
	[1, 31],
	[1, 12],
	[0, 6],
] as const;
const LEN_MEANS_ALL = [60, 24, 31, 12, 7] as const;
const DOW_FIELD = 4;
const DAY_FIELD = 2;
const WEEKDAYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"] as const;
const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"] as const;
const ALPHACONV: readonly Readonly<Record<string, number | "l">>[] = [
	{},
	{},
	{ l: "l" },
	Object.fromEntries(MONTHS.map((name, index) => [name, index + 1])),
	Object.fromEntries(WEEKDAYS.map((name, index) => [name, index])),
];

const STEP_SEARCH = /^([^-]+)-([^-/]+)(\/(\d+))?$/;
const ONLY_INT = /^\d+$/;
const STAR_OR_INT = /^(\d+|\*)$/;
const FIELD = /[^ \t\n\r\f\v]+/g;
const HASH_EXPRESSION = /^(h|r)(\((\d+)-(\d+)\))?(\/(\d+))?$/;
const W = WEEKDAYS.join("|");
const M = MONTHS.join("|");
const SPECIAL_DOW = new RegExp(`^(?<pre>((?<he>((${W})(-(${W}))?)|((${M})(-(${M}))?)|\\w+)#)|l)(?<last>\\d+)$`);

/** croniter refused the expression; the message is croniter's. */
export class CrontabError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "CrontabError";
	}
}

type Value = number | "*" | "l";
type Nth = number | "l";

/** An expanded unix cron expression: each field's values, "*" for any. */
export type Crontab = Readonly<{
	minutes: readonly Value[];
	hours: readonly Value[];
	weekdays: readonly Value[];
	/** Weekdays restricted to their nth (1–5) or last ("l") occurrence in the month. */
	nthWeekday: ReadonlyMap<number, ReadonlySet<Nth>>;
}>;

function alphaconv(index: number, key: string, expressions: readonly string[]): number | "l" {
	const value = ALPHACONV[index]?.[key];
	if (value === undefined || !Object.hasOwn(ALPHACONV[index] ?? {}, key)) {
		throw new CrontabError(`[${expressions.join(" ")}] is not acceptable`);
	}
	return value;
}

// LOWMAP: 7 is Sunday in the day-of-week field.
function valueAlias<T extends Value>(value: T, index: number): T | 0 {
	return index === DOW_FIELD && value === 7 ? 0 : value;
}

function pythonRange(start: number, stop: number, step: number): number[] {
	const out: number[] = [];
	for (let value = start; value < stop; value += step) out.push(value);
	return out;
}

function pythonRepr(values: Iterable<Nth | Value>): string {
	const sorted = [...values].sort((a, b) =>
		typeof a === "number" && typeof b === "number" ? a - b : String(a).localeCompare(String(b)),
	);
	return sorted.map((value) => (typeof value === "number" ? String(value) : `'${value}'`)).join(", ");
}

/**
 * croniter(expression) for a five-field expression, as croniter._expand reads it. Hashed (H) expressions need a
 * hash ID Django never passes; random (R) ones draw a new value each time croniter reads them and are refused here.
 */
export function parseCrontab(expression: string): Crontab {
	const expressions = expression.toLowerCase().match(FIELD) ?? [];
	if (expressions.length !== 5) {
		throw new CrontabError("Exactly 5, 6 or 7 columns has to be specified for iterator expression.");
	}
	const expanded: Value[][] = [];
	const nthWeekday = new Map<number, Set<Nth>>();

	expressions.forEach((field, index) => {
		const [low, high] = RANGES[index] ?? [0, 0];
		let expr = field;
		const hash = HASH_EXPRESSION.exec(expr);
		if (hash?.[1] === "h") throw new CrontabError("Hashed definitions must include hash_id");
		if (hash?.[1] === "r") throw new CrontabError(`[${expression}] is not acceptable, random values are not supported`);
		if (expr.includes("?")) {
			if (expr !== "?") {
				throw new CrontabError(`[${expression}] is not acceptable. Question mark can not used with other characters`);
			}
			if (index !== DAY_FIELD && index !== DOW_FIELD) {
				throw new CrontabError(
					`[${expression}] is not acceptable. Question mark can only used in day_of_month or day_of_week`,
				);
			}
			expr = "*";
		}

		const pending: (string | number)[] = expr.split(",");
		const result: Value[] = [];
		const seen = new Set<string | number>();
		while (pending.length > 0) {
			let element = String(pending.pop());
			let nth: Nth | undefined;
			if (index === DOW_FIELD) {
				const special = SPECIAL_DOW.exec(element)?.groups;
				if (special?.last !== undefined) {
					if (special.he) {
						element = special.he;
						nth = Number.parseInt(special.last, 10);
						if (!(nth >= 1 && nth <= 5)) {
							throw new CrontabError(`[${expression}] is not acceptable. Invalid day_of_week value: '${special.last}'`);
						}
					} else {
						element = special.last;
						nth = "l";
					}
				}
			}

			let text = element.replace(/^\*(\/.+)$/, `${low}-${high}$1`);
			let match = STEP_SEARCH.exec(text);
			let startWithStep = false;
			if (!match) {
				text = element.replace(/^(.+)\/(.+)$/, `$1-${high}/$2`);
				match = STEP_SEARCH.exec(text);
				startWithStep = match !== null;
			}

			if (match) {
				let lowText = match[1] ?? "";
				let highText = match[2] ?? "";
				if (!ONLY_INT.test(lowText)) lowText = String(alphaconv(index, lowText, expressions));
				if (!ONLY_INT.test(highText)) highText = String(alphaconv(index, highText, expressions));
				const step = match[4] === undefined ? 1 : Number.parseInt(match[4], 10);
				if (step === 0) throw new CrontabError(`[${expression}] step '0' in field ${index} is not acceptable`);
				if (!ONLY_INT.test(lowText) || !ONLY_INT.test(highText)) {
					throw new CrontabError(`[${expression}] bands '${lowText}-${highText}' in field ${index} are not acceptable`);
				}
				let from = valueAlias(Number.parseInt(lowText, 10), index);
				let to = valueAlias(Number.parseInt(highText, 10), index);
				if (Math.max(from, to) > Math.max(low, high)) throw new CrontabError(`${expression} is out of bands`);
				// A written equal range ("mon-mon") is the whole cycle; "{max}/{step}" is the single value.
				if (from === to && !startWithStep) [from, to] = [low, high];
				const startAtFieldMax = startWithStep && from === to;
				let values: (number | string)[];
				if (startAtFieldMax) {
					values = [from];
				} else if (from > to) {
					// A range that wraps, as sat-sun or apr-jan, keeping its step across the end of the field.
					const range = pythonRange(from, high + 1, step);
					let skip = 0;
					const last = range.at(-1);
					if (last !== undefined) {
						const alreadySkipped = high - last;
						if (last - low + step > high - low + 1 && alreadySkipped < step) skip = step - alreadySkipped;
					}
					values = [...range, ...pythonRange(low + skip, to + 1, step)];
				} else {
					values = pythonRange(from, to + 1, step);
				}
				if (index === DOW_FIELD && nth !== undefined && nth !== "l") values = values.map((value) => `${value}#${nth}`);
				for (const value of values) {
					if (seen.has(value)) continue;
					pending.push(value);
				}
				for (const value of values) seen.add(value);
				continue;
			}

			if (text.startsWith("-")) {
				throw new CrontabError(`[${expression}] is not acceptable, negative numbers not allowed`);
			}
			let value: Value =
				text === "*" ? "*" : STAR_OR_INT.test(text) ? Number.parseInt(text, 10) : alphaconv(index, text, expressions);
			value = valueAlias(value, index);
			if (value !== "*" && value !== "l" && (value < low || value > high)) {
				throw new CrontabError(`[${expression}] is not acceptable, out of range`);
			}
			result.push(value);
			if (index === DOW_FIELD && nth !== undefined && typeof value === "number") {
				const set = nthWeekday.get(value) ?? new Set<Nth>();
				set.add(nth);
				nthWeekday.set(value, set);
			}
		}

		let unique = [...new Set(result)];
		if (unique.length === LEN_MEANS_ALL[index]) {
			const keep =
				(index === DAY_FIELD && !(expressions[DOW_FIELD] ?? "").includes("*")) ||
				(index === DOW_FIELD && !(expressions[DAY_FIELD] ?? "").includes("*"));
			if (!keep) unique = ["*"];
		}
		expanded.push(unique);
	});

	if (nthWeekday.size > 0) {
		const weekdays = new Set(expanded[DOW_FIELD]);
		const literal = [...weekdays].filter(
			(value) => value !== "*" && !(typeof value === "number" && nthWeekday.has(value)),
		);
		if (literal.length > 0 && weekdays.size !== LEN_MEANS_ALL[DOW_FIELD]) {
			const nth = [...nthWeekday].map(([day, set]) => `${day}: {${pythonRepr(set)}}`).join(", ");
			throw new CrontabError(
				"day-of-week field does not support mixing literal values and nth day of week syntax." +
					`  Cron: '${expression}'    dow={${pythonRepr(literal)}} vs nth={${nth}}`,
			);
		}
	}

	return {
		minutes: expanded[0] ?? [],
		hours: expanded[1] ?? [],
		weekdays: expanded[DOW_FIELD] ?? [],
		nthWeekday,
	};
}

type Wall = { year: number; month: number; day: number; hour: number; minute: number };

const formatters = new Map<string, Intl.DateTimeFormat>();

function formatter(timeZone: string): Intl.DateTimeFormat {
	let format = formatters.get(timeZone);
	if (!format) {
		format = new Intl.DateTimeFormat("en-US", {
			timeZone,
			hourCycle: "h23",
			year: "numeric",
			month: "numeric",
			day: "numeric",
			hour: "numeric",
			minute: "numeric",
		});
		formatters.set(timeZone, format);
	}
	return format;
}

/** The wall clock of an instant in a zone. */
export function wallClock(instant: number, timeZone: string): Wall {
	const parts: Record<string, number> = {};
	for (const part of formatter(timeZone).formatToParts(instant)) {
		if (part.type !== "literal") parts[part.type] = Number(part.value);
	}
	return {
		year: parts.year ?? 0,
		month: parts.month ?? 0,
		day: parts.day ?? 0,
		hour: parts.hour ?? 0,
		minute: parts.minute ?? 0,
	};
}

function wallMs({ year, month, day, hour, minute }: Wall): number {
	return Date.UTC(year, month - 1, day, hour, minute);
}

function any(values: readonly Value[]): boolean {
	return values.includes("*");
}

function numbers(values: readonly Value[], count: number): number[] {
	return any(values) ? pythonRange(0, count, 1) : values.filter((value): value is number => typeof value === "number");
}

function dayMatches(cron: Crontab, year: number, month: number, day: number): boolean {
	if (any(cron.weekdays)) return true;
	const weekday = new Date(Date.UTC(year, month - 1, day)).getUTCDay();
	if (!cron.weekdays.includes(weekday)) return false;
	const nth = cron.nthWeekday.get(weekday);
	if (!nth) return true;
	const daysInMonth = new Date(Date.UTC(year, month, 0)).getUTCDate();
	return (nth.has("l") && day + 7 > daysInMonth) || nth.has(Math.ceil(day / 7));
}

const DAY_MS = 86_400_000;
const MINUTE_MS = 60_000;

function offset(instant: number, timeZone: string): number {
	return wallMs(wallClock(instant, timeZone)) - instant;
}

/**
 * The instants croniter gives a wall-clock minute: one, two in an hour the clocks repeat, and for a minute the
 * clocks skip the instant they jump at (02:30 on the spring day in Europe/Berlin fires at 03:00 CEST).
 */
function instantsOf(local: number, timeZone: string): number[] {
	const before = offset(local - DAY_MS, timeZone);
	const after = offset(local + DAY_MS, timeZone);
	const found = new Set<number>();
	for (const candidate of [local - before, local - after]) {
		if (wallMs(wallClock(candidate, timeZone)) === local) found.add(candidate);
	}
	if (found.size === 0 && after > before) {
		// In a gap: the jump lies between the two readings; find its minute.
		let low = local - after;
		let high = local - before;
		while (high - low > MINUTE_MS) {
			const middle = low + Math.floor((high - low) / 2 / MINUTE_MS) * MINUTE_MS;
			if (offset(middle, timeZone) === after) high = middle;
			else low = middle;
		}
		found.add(high);
	}
	return [...found];
}

// Every schedule this port accepts occurs within a year; the bound only stops a search that cannot succeed.
const SEARCH_DAYS = 400;

/** croniter(expression, after).get_next(): the first occurrence after an instant, or null within the bound. */
export function nextOccurrence(cron: Crontab, after: number, timeZone: string): number | null {
	const hours = numbers(cron.hours, 24);
	const minutes = numbers(cron.minutes, 60);
	const start = wallClock(after - DAY_MS, timeZone);
	let date = Date.UTC(start.year, start.month - 1, start.day);
	for (let days = 0; days <= SEARCH_DAYS; days++, date += DAY_MS) {
		const day = new Date(date);
		if (!dayMatches(cron, day.getUTCFullYear(), day.getUTCMonth() + 1, day.getUTCDate())) continue;
		let best: number | null = null;
		for (const hour of hours) {
			for (const minute of minutes) {
				for (const instant of instantsOf(date + hour * 3_600_000 + minute * MINUTE_MS, timeZone)) {
					if (instant > after && (best === null || instant < best)) best = instant;
				}
			}
		}
		if (best !== null) return best;
	}
	return null;
}

/**
 * croniter.match for a whole minute: whether an occurrence falls on the minute's wall clock. That includes a
 * skipped minute's occurrence at the instant the clocks jump, and both readings of a repeated minute.
 */
export function matchesMinute(cron: Crontab, instant: number, timeZone: string): boolean {
	const next = nextOccurrence(cron, instant - MINUTE_MS, timeZone);
	return next !== null && wallMs(wallClock(next, timeZone)) === wallMs(wallClock(instant, timeZone));
}
