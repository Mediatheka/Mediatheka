import { createHash } from "node:crypto";

// django:download/src/channel_schedule.py: the adaptive plan of one channel check, in epoch seconds (UTC), extended by
// late upload detection to find late uploads within hours (docs/channel-check-observations.md). The replays in
// docs/channel-schedule.json pin its outputs; check-plan.test.ts runs them unchanged.

const HOUR = 3600;
const DAY = 24 * HOUR;

/** A predicted release window: half-open [start, end), and whether it is already the retry of an empty window. */
export type Prediction = [start: number, end: number, retried: boolean];

/** Published values by video ID: an ISO date ("2026-01-05"), an ISO instant, or null when unknown. */
export type Publications = Record<string, string | null>;

export type CheckOutcome = "skipped" | "error" | "hit" | "surprise" | "quiet" | "late" | "miss";
/** expiry: the plan was moved before the end a source announced for a queued episode (due.ts boundByExpiry). */
export type PlanReason = "window" | "fallback" | "checkpoint" | "empty_retry" | "error_retry" | "expiry";

export type CheckRecord = {
	checked_at: number;
	prediction: Prediction | null;
	discovered: Publications;
	outcome: CheckOutcome;
	next_at: number;
	next_prediction: Prediction | null;
	reason: PlanReason;
};

/** Python's a % b for a positive divisor: never negative. */
function mod(a: number, b: number): number {
	return ((a % b) + b) % b;
}

/** statistics.median_low */
function medianLow(values: readonly number[]): number {
	const sorted = [...values].sort((a, b) => a - b);
	return sorted[Math.floor((sorted.length - 1) / 2)] as number;
}

/** date.fromisoformat(value[:10]) as the epoch seconds of that UTC midnight; throws like Python on a bad date. */
function epochDay(value: string): number {
	const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value.slice(0, 10));
	const date = match && new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3])));
	if (!match || !date || date.getUTCDate() !== Number(match[3]) || date.getUTCMonth() !== Number(match[2]) - 1) {
		throw new Error(`Invalid isoformat string: '${value.slice(0, 10)}'`);
	}
	date.setUTCFullYear(Number(match[1]));
	return date.getTime() / 1000;
}

/**
 * datetime.fromisoformat(value).timestamp() for the instants this plan stores: a date, "T" or a space, hours and
 * minutes, optional seconds and fraction, and "Z" or an offset. A value without offset is read as UTC; the plan only
 * stores instants with one.
 */
export function isoSeconds(value: string): number {
	const match =
		/^(\d{4}-\d{2}-\d{2})[T ](\d{2}):(\d{2})(?::(\d{2})(?:[.,](\d{1,6}))?)?(Z|[+-]\d{2}:?\d{2}(?::?\d{2})?)?$/.exec(
			value,
		);
	if (!match) throw new Error(`Invalid isoformat string: '${value}'`);
	const [, day = "", hour = "", minute = "", second = "0", fraction = "", zone = "Z"] = match;
	let offset = 0;
	if (zone !== "Z") {
		const digits = zone.slice(1).replaceAll(":", "");
		offset =
			(Number(digits.slice(0, 2)) * HOUR + Number(digits.slice(2, 4)) * 60 + Number(digits.slice(4, 6) || 0)) *
			(zone.startsWith("-") ? -1 : 1);
	}
	return (
		epochDay(day) +
		Number(hour) * HOUR +
		Number(minute) * 60 +
		Number(second) +
		Number(`0.${fraction.padEnd(6, "0")}`) -
		offset
	);
}

/** fallback_due: the next UTC minute on a stable six-hour phase of the channel, so a restart starts no herd. */
export function fallbackDue(now: number, channelId: string): number {
	const interval = 6 * HOUR;
	const phase = (createHash("sha256").update(channelId, "utf8").digest().readUInt32BE(0) % 360) * 60;
	return now + (mod(phase - now, interval) || interval);
}

type Cadence = [anchor: number, interval: number, daily: boolean];

/** The newest eight distinct samples of the last 90 days, oldest first. */
function recent(samples: Iterable<number>, now: number): number[] {
	return [...new Set(samples)]
		.filter((t) => now - 90 * DAY <= t && t <= now)
		.sort((a, b) => a - b)
		.slice(-8);
}

function fitCadence(samples: Iterable<number>, now: number, daily: boolean): Cadence | null {
	const times = recent(samples, now);
	const gaps = times.slice(1).map((t, i) => t - (times[i] as number));
	if (gaps.length < 3) return null;
	// Hold out the newest two gaps: both must match predictions made using only the earlier gaps. A precise fit
	// allows an eighth of the interval (at least an hour) of upload-time jitter, as a daily channel publishing
	// between 16:00 and 20:00 shows; a wider spread falls back to whole-day windows.
	for (const i of [gaps.length - 2, gaps.length - 1]) {
		const expected = medianLow(gaps.slice(0, i));
		const tolerance = daily ? DAY : Math.max(HOUR, expected / 8);
		if (Math.abs((gaps[i] as number) - expected) > tolerance) return null;
	}
	const interval = medianLow(gaps);
	if (interval < (daily ? DAY : 4 * HOUR)) return null;
	return [times.at(-1) as number, interval, daily];
}

function recentValues(history: Publications, now: number): string[] {
	const oldest = Math.floor((now - 90 * DAY) / DAY) * DAY;
	return Object.values(history).filter((v): v is string => Boolean(v) && epochDay(v as string) >= oldest);
}

function preciseTimes(values: readonly string[]): number[] {
	return values.filter((v) => v.length > 10).map((v) => Math.trunc(isoSeconds(v)));
}

function cadenceOf(history: Publications, now: number): Cadence | null {
	const values = recentValues(history, now);
	return fitCadence(preciseTimes(values), now, false) ?? fitCadence(values.map(epochDay), now, true);
}

/** The usual UTC time of day of the channel's recent precise uploads in seconds, null without any. */
function usualTimeOfDay(history: Publications, now: number): number | null {
	const times = recent(preciseTimes(recentValues(history, now)), now);
	return times.length ? medianLow(times.map((t) => mod(t, DAY))) : null;
}

/** True for a whole-day window of the daily fit; precise windows span two hours. */
function wholeDay(prediction: Prediction): boolean {
	return prediction[1] - prediction[0] >= DAY;
}

/** Hours a daily window keeps being checked after the usual upload time: a quarter of the day. */
const DAILY_FOLLOW_UP = DAY / 4;

/**
 * The next check of a window that has not ended: a quarter hour after its end, or for a whole-day window first an
 * hour and a quarter after the usual upload time of day, then hourly for a quarter of the day. A channel
 * without precise upload times keeps the check after the day ends.
 */
function windowCheck(prediction: Prediction, now: number, history: Publications): number {
	const close = prediction[1] + HOUR / 4;
	const usual = wholeDay(prediction) ? usualTimeOfDay(history, now) : null;
	if (usual === null) return close;
	const first = prediction[0] + usual + HOUR + HOUR / 4;
	if (now < first) return Math.min(first, close);
	const next = first + (Math.floor((now - first) / HOUR) + 1) * HOUR;
	return next <= first + DAILY_FOLLOW_UP && next < close ? next : close;
}

/**
 * The next follow-up after an empty precise window that was already retried once: every hour (every two for
 * cadences longer than two days) while a quarter of the interval since the window's end has not passed, so a late
 * upload is found within hours instead of a whole interval later. Null when the follow-ups are over or the
 * cycle's upload has been found outside the window.
 */
function followUp(prediction: Prediction, now: number, history: Publications): number | null {
	if (wholeDay(prediction) || now < prediction[1]) return null;
	const cadence = cadenceOf(history, now);
	if (!cadence || cadence[2]) return null;
	const [anchor, interval] = cadence;
	// An upload of this cycle just outside the window was found already: nothing is late.
	if (anchor > prediction[0] - interval / 2) return null;
	const next = now + (interval > 2 * DAY ? 2 * HOUR : HOUR);
	return next <= prediction[1] + interval / 4 ? next : null;
}

function matches(value: string | null, start: number, end: number): boolean {
	if (!value) return false;
	if (value.length === 10) {
		// A date-only result can confirm a whole-day prediction, not an hour.
		const instant = epochDay(value);
		return start <= instant && instant + DAY <= end;
	}
	const instant = isoSeconds(value);
	return start <= instant && instant < end;
}

function outcomeOf(
	now: number,
	prediction: Prediction | null,
	discovered: Publications,
	failed: boolean,
): CheckOutcome {
	if (failed) return "error";
	if (prediction && Object.values(discovered).some((v) => matches(v, prediction[0], prediction[1]))) return "hit";
	if (Object.keys(discovered).length) return "surprise";
	// A retried window was already counted as a miss; its follow-ups are quiet however late they run.
	if (!prediction || now < prediction[1] || prediction[2]) return "quiet";
	if (now > prediction[1] + 2 * HOUR) return "late";
	return "miss";
}

function nextWindow(now: number, history: Publications): [Prediction | null, number, PlanReason] {
	const cadence = cadenceOf(history, now);
	if (!cadence) return [null, 48 * HOUR, "fallback"];
	const [anchor, interval, daily] = cadence;
	// An old series with no recent release must not predict forever.
	if (now - anchor > Math.max(7 * DAY, 2 * interval)) return [null, 48 * HOUR, "fallback"];
	const [before, after] = daily ? [0, DAY] : [HOUR, HOUR];
	const center = anchor + Math.max(1, Math.floor((now - anchor - after) / interval) + 1) * interval;
	const end = center + after;
	const upcoming: Prediction = [center - before, end, false];
	return [upcoming, windowCheck(upcoming, now, history) - now, "window"];
}

export type ScheduleInput = {
	checkedAt: number;
	history: Publications;
	discovered: Publications;
	prediction?: Prediction | null;
	failed?: boolean;
	skipped?: boolean;
	channelId?: string;
};

/** schedule: the check record and the next plan. Windows are half-open. */
export function schedule({
	checkedAt: now,
	history,
	discovered,
	prediction = null,
	failed = false,
	skipped = false,
	channelId = "",
}: ScheduleInput): CheckRecord {
	const outcome = skipped ? "skipped" : outcomeOf(now, prediction, discovered, failed);
	const retry =
		(outcome === "miss" || outcome === "surprise") &&
		prediction !== null &&
		!prediction[2] &&
		prediction[1] <= now &&
		now <= prediction[1] + 2 * HOUR;
	const following = outcome === "quiet" && prediction?.[2] ? followUp(prediction, now, history) : null;
	let upcoming: Prediction | null;
	let delay: number;
	let reason: PlanReason;
	if (failed || retry) {
		upcoming = retry && prediction ? [prediction[0], prediction[1], true] : prediction;
		delay = HOUR;
		reason = retry ? "empty_retry" : "error_retry";
	} else if (following !== null && prediction) {
		upcoming = prediction;
		delay = following - now;
		reason = "empty_retry";
	} else {
		[upcoming, delay, reason] = nextWindow(now, history);
		if (prediction && now < prediction[1] && (outcome === "quiet" || outcome === "skipped")) {
			upcoming = prediction;
			delay = windowCheck(prediction, now, history) - now;
			reason = "window";
		}
	}
	if (reason === "fallback") delay = fallbackDue(now, channelId) - now;
	if (delay > 48 * HOUR) {
		delay = 48 * HOUR;
		reason = "checkpoint";
	}
	return {
		checked_at: now,
		prediction,
		discovered,
		outcome,
		next_at: now + delay,
		next_prediction: upcoming,
		reason,
	};
}
