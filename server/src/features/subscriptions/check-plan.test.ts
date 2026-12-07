import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { fallbackDue, isoSeconds, type Prediction, type Publications, schedule } from "./check-plan.ts";

// The language-neutral replays of docs/channel-schedule.json, read unchanged.
type Replay = {
	name: string;
	input: {
		checked_at: number;
		history: Publications;
		discovered: Publications;
		prediction?: Prediction | null;
		failed?: boolean;
	};
	output: unknown;
};

const replays = JSON.parse(
	readFileSync(new URL("../../../../docs/channel-schedule.json", import.meta.url), "utf8"),
) as Replay[];

describe("channel check plan", () => {
	it("reads every replay", () => {
		expect(replays.length).toBe(9);
	});

	for (const replay of replays) {
		it(replay.name, () => {
			const { input } = replay;
			expect(
				schedule({
					checkedAt: input.checked_at,
					history: input.history,
					discovered: input.discovered,
					prediction: input.prediction ?? null,
					failed: input.failed ?? false,
				}),
			).toEqual(replay.output);
		});
	}

	it("staggers fallbacks by channel on the minute and never in the past", () => {
		// hashlib.sha256(b"UCabc").digest()[:4] as Python reads it, 360 minutes, six hours.
		const now = 1767611700;
		const due = fallbackDue(now, "UCabc");
		expect(due).toBeGreaterThan(now);
		expect(due - now).toBeLessThanOrEqual(6 * 3600);
		expect(due % 60).toBe(0);
		expect(fallbackDue(due, "UCabc")).toBe(due + 6 * 3600);
	});

	it("reads the instants the plan stores", () => {
		expect(isoSeconds("2026-01-05T10:00:00Z")).toBe(1767607200);
		expect(isoSeconds("2026-01-05T10:00:00+00:00")).toBe(1767607200);
		expect(isoSeconds("2026-01-05T11:00:00+01:00")).toBe(1767607200);
		expect(isoSeconds("2026-01-05T10:00:00.250000+00:00")).toBe(1767607200.25);
		expect(() => isoSeconds("2026-02-30T10:00:00Z")).toThrow();
	});

	it("checks an hourly prediction strictly before its end", () => {
		const prediction: Prediction = [1767603600, 1767610800, false];
		const at = (iso: string) =>
			schedule({ checkedAt: 1767611700, history: {}, discovered: { v: iso }, prediction }).outcome;
		expect(at("2026-01-05T09:00:00+00:00")).toBe("hit");
		expect(at("2026-01-05T11:00:00+00:00")).toBe("surprise");
	});
});

// GothamChess's public publish history as of 2026-12-07 (fixtures/gothamchess-history.json).
const gotham = (
	JSON.parse(readFileSync(new URL("./fixtures/gothamchess-history.json", import.meta.url), "utf8")) as {
		history: Publications;
	}
).history;
const HOUR = 3600;
const DAY = 24 * HOUR;
const at = (iso: string) => Date.parse(iso) / 1000;
const publishedBy = (uploads: Publications, instant: number): Publications =>
	Object.fromEntries(Object.entries(uploads).filter(([, v]) => !v || isoSeconds(v) <= instant));

/** Runs the plan from `from` to `to` as the scheduler would, each check discovering what was published since. */
function replay(uploads: Publications, from: number, to: number) {
	const checks: { at: number; prediction: Prediction | null }[] = [];
	const found = new Map<string, number>();
	const known = new Set(Object.keys(publishedBy(uploads, from)));
	let prediction: Prediction | null = null;
	let now = from;
	while (now < to) {
		const history = publishedBy(uploads, now);
		const discovered: Publications = {};
		for (const [id, value] of Object.entries(history)) {
			if (known.has(id)) continue;
			known.add(id);
			discovered[id] = value;
			found.set(id, now);
		}
		const record = schedule({ checkedAt: now, history, discovered, prediction, channelId: "UCgotham" });
		checks.push({ at: now, prediction });
		prediction = record.next_prediction;
		now = record.next_at;
	}
	const perDay = new Map<number, number>();
	for (const check of checks) perDay.set(Math.floor(check.at / DAY), (perDay.get(Math.floor(check.at / DAY)) ?? 0) + 1);
	return { checks, found, maxPerDay: Math.max(...perDay.values()) };
}

describe("late uploads (#88)", () => {
	it("follows up GothamChess's empty 2026-12-01 window until the 20:15 upload is found", () => {
		const history = publishedBy(gotham, at("2026-12-01T19:00:00Z"));
		const window: Prediction = [at("2026-12-01T16:45:00Z"), at("2026-12-01T18:45:00Z"), false];
		const miss = schedule({ checkedAt: at("2026-12-01T19:00:00Z"), history, discovered: {}, prediction: window });
		expect(miss).toMatchObject({ outcome: "miss", next_at: at("2026-12-01T20:00:00Z"), reason: "empty_retry" });
		const empty = schedule({ checkedAt: miss.next_at, history, discovered: {}, prediction: miss.next_prediction });
		expect(empty).toMatchObject({ outcome: "quiet", next_at: at("2026-12-01T21:00:00Z"), reason: "empty_retry" });
		const late = { pXSVNgRAodU: gotham.pXSVNgRAodU ?? null };
		const found = schedule({
			checkedAt: empty.next_at,
			history: { ...history, ...late },
			discovered: late,
			prediction: empty.next_prediction,
		});
		expect(found.outcome).toBe("surprise");
		expect(found.checked_at - at("2026-12-01T20:15:02Z")).toBeLessThan(2 * HOUR);
		expect(found.next_prediction?.[0]).toBeGreaterThan(at("2026-12-02T00:00:00Z"));
	});

	it("keeps GothamChess's ordinary upload-time jitter in a precise window", () => {
		const now = at("2026-12-05T19:00:00Z");
		const record = schedule({ checkedAt: now, history: publishedBy(gotham, now), discovered: {} });
		const [start, end] = record.next_prediction ?? [0, 0];
		expect(end - start).toBe(2 * HOUR);
	});

	it("checks GothamChess's stored whole-day window after its usual upload time, then hourly", () => {
		// The stored plan of 2026-12-07; the median time of day of its last eight uploads is 18:17:04.
		const window: Prediction = [at("2026-12-07T00:00:00Z"), at("2026-12-08T00:00:00Z"), false];
		const morning = schedule({
			checkedAt: at("2026-12-07T06:00:00Z"),
			history: gotham,
			discovered: {},
			prediction: window,
			skipped: true,
		});
		expect(morning).toMatchObject({ next_at: at("2026-12-07T19:32:04Z"), next_prediction: window, reason: "window" });
		const evening = schedule({ checkedAt: morning.next_at, history: gotham, discovered: {}, prediction: window });
		expect(evening).toMatchObject({ outcome: "quiet", next_at: at("2026-12-07T20:32:04Z"), next_prediction: window });
		const late = schedule({
			checkedAt: at("2026-12-07T23:32:04Z"),
			history: gotham,
			discovered: {},
			prediction: window,
		});
		expect(late).toMatchObject({ outcome: "quiet", next_at: at("2026-12-08T00:15:00Z"), next_prediction: window });
	});

	it("replays GothamChess's November and December with bounded checks", () => {
		const { checks, found, maxPerDay } = replay(gotham, at("2026-11-01T00:00:00Z"), at("2026-12-07T19:00:00Z"));
		expect((found.get("pXSVNgRAodU") ?? Infinity) - at("2026-12-01T20:15:02Z")).toBeLessThan(2 * HOUR);
		// Whole-day windows are checked during their day, not only after it ends.
		const daily = checks.filter(({ prediction }) => prediction && prediction[1] - prediction[0] === DAY);
		expect(daily.some(({ at, prediction }) => prediction && at < prediction[1])).toBe(true);
		expect(maxPerDay).toBeLessThanOrEqual(8);
	});

	it("bounds the checks of a channel that goes silent at fourteen a day", () => {
		// Worst case: a cadence just under two days runs twelve hourly checks after its empty window, and the series
		// goes stale the same day, adding two six-hourly fallback checks. A four-hour cadence stays at twelve.
		const start = at("2026-09-01T00:00:00Z");
		for (const interval of [4 * HOUR, DAY, 45 * HOUR, 96 * HOUR, 7 * DAY]) {
			const uploads = Object.fromEntries(
				Array.from({ length: 12 }, (_, i) => [`v${i}`, new Date((start + i * interval) * 1000).toISOString()]),
			);
			const from = start + 5 * interval + 60;
			expect(replay(uploads, from, from + 30 * DAY).maxPerDay).toBeLessThanOrEqual(14);
		}
	});
});
