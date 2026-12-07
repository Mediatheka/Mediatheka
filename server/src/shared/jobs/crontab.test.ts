import { describe, expect, it } from "vitest";
import { CrontabError, matchesMinute, nextOccurrence, parseCrontab, wallClock } from "./crontab.ts";
import recorded from "./schedule-fixtures.json" with { type: "json" };
import { isDue, scheduleCrontab } from "./schedules.ts";

// schedule-fixtures.json holds croniter's own answers (recorded from Django at v2026.12.07.1): the due rule of
// Django's dispatch_schedules for schedules in four zones, around their clock changes and on ordinary days, with no
// last run, recent last runs and last runs up to two years back.

type Row = [schedule: string, zone: string, lastRunAt: string | null, minute: string, django: boolean, due: boolean];
const fixtures = {
	dispatch: (recorded.dispatch as Row[]).map(([schedule, zone, last_run_at, minute, django, due]) => ({
		schedule,
		zone,
		last_run_at,
		minute,
		django,
		due,
	})),
};

describe("the due rule against croniter's answers", () => {
	it("agrees with every recorded case, comparing instants", () => {
		const wrong = fixtures.dispatch.filter((fixture) => {
			const cron = scheduleCrontab(fixture.schedule);
			if (!cron) throw new Error(`not a schedule: ${fixture.schedule}`);
			const lastRunAt = fixture.last_run_at === null ? null : new Date(fixture.last_run_at);
			return isDue(cron, lastRunAt, Date.parse(fixture.minute), fixture.zone) !== fixture.due;
		});
		expect(wrong).toEqual([]);
		expect(fixtures.dispatch.length).toBeGreaterThan(5_000);
	});

	it("differs from Django only where Django compares wall clocks in the hour the clocks repeat", () => {
		// Django compares two datetimes of one zone, which Python does by wall clock. In the hour the clocks go
		// back, that fires early (after the first 02:30, the second reads as due at 02:31, 02:32, … every minute until
		// 02:59 of summer time) and late (a 02:30 after a last run before the night waits for 02:30 of winter time).
		// The port fires the first and the second 02:30 once each, when they come.
		const hour = 3_600_000;
		const same = (a: number, b: number, zone: string) =>
			JSON.stringify(wallClock(a, zone)) === JSON.stringify(wallClock(b, zone));
		const differing = fixtures.dispatch.filter((fixture) => fixture.django !== fixture.due);
		expect(differing.length).toBeGreaterThan(0);
		for (const fixture of differing) {
			const minute = Date.parse(fixture.minute);
			const repeated = same(minute - hour, minute, fixture.zone) || same(minute + hour, minute, fixture.zone);
			expect({ ...fixture, repeated }).toMatchObject({ repeated: true });
			expect(fixture.last_run_at).not.toBeNull();
		}
	});
});

describe("occurrences across clock changes (Europe/Berlin)", () => {
	const zone = "Europe/Berlin";
	const at = (iso: string) => Date.parse(iso);

	it("moves a skipped time to the instant the clocks jump, as croniter does", () => {
		const cron = parseCrontab("30 2 * * *");
		expect(nextOccurrence(cron, at("2025-03-29T23:30:00Z"), zone)).toBe(at("2025-03-30T01:00:00Z"));
		expect(matchesMinute(cron, at("2025-03-30T01:00:00Z"), zone)).toBe(true);
		expect(matchesMinute(cron, at("2025-03-30T01:30:00Z"), zone)).toBe(false);
	});

	it("gives a repeated time both of its instants", () => {
		const cron = parseCrontab("30 2 * * *");
		expect(nextOccurrence(cron, at("2025-10-25T23:30:00Z"), zone)).toBe(at("2025-10-26T00:30:00Z"));
		expect(nextOccurrence(cron, at("2025-10-26T00:30:00Z"), zone)).toBe(at("2025-10-26T01:30:00Z"));
		expect(isDue(cron, new Date("2025-10-26T00:30:00Z"), at("2025-10-26T00:31:00Z"), zone)).toBe(false);
	});

	it("reads nth and last weekdays of the month", () => {
		expect(nextOccurrence(parseCrontab("0 0 * * 1#2"), at("2026-01-01T00:00:00Z"), "UTC")).toBe(
			at("2026-01-12T00:00:00Z"),
		);
		expect(nextOccurrence(parseCrontab("0 0 * * l5"), at("2026-01-01T00:00:00Z"), "UTC")).toBe(
			at("2026-01-30T00:00:00Z"),
		);
	});
});

describe("parseCrontab", () => {
	it("refuses random values, which croniter would draw anew on every read", () => {
		// Django accepts "R" and its dispatcher would read a new hour each minute; such a schedule cannot fire as
		// stored, so the port refuses it.
		expect(() => parseCrontab("0 r * * *")).toThrow(CrontabError);
	});
});
