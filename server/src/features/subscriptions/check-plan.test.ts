import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { fallbackDue, isoSeconds, type Prediction, type Publications, schedule } from "./check-plan.ts";

// The language-neutral replays of backend/docs/channel-schedule.json, read unchanged.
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
	readFileSync(new URL("../../../../backend/docs/channel-schedule.json", import.meta.url), "utf8"),
) as Replay[];

describe("channel check plan", () => {
	it("reads every replay", () => {
		expect(replays.length).toBe(7);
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
