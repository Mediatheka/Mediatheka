import { describe, expect, it } from "vitest";
import { availabilitySummary } from "./jobs.ts";

describe("availabilitySummary", () => {
	it.each([
		[0, null],
		[1, "Checked availability for 1 video."],
		[12, "Checked availability for 12 videos."],
	])("%d checked videos read %s", (count, text) => {
		expect(availabilitySummary(count)).toBe(text);
	});
});
