import { describe, expect, it } from "vitest";
import { downloadSummary, queuedSummary } from "./jobs.ts";

describe("downloadSummary", () => {
	it.each([
		[0, null],
		[1, "downloaded 1 video."],
		[3, "downloaded 3 videos."],
	])("%d videos read %s", (count, text) => {
		expect(downloadSummary(count)).toBe(text);
	});
});

describe("queuedSummary", () => {
	it.each([
		[0, null],
		[1, "added 1 video to the queue"],
		[4, "added 4 videos to the queue"],
	])("%d queued videos read %s", (count, text) => {
		expect(queuedSummary(count)).toBe(text);
	});
});
