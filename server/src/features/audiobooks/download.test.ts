import { describe, expect, it } from "vitest";
import { partsSummary, playlistSummary } from "./download.ts";

describe("audiobook download results", () => {
	it.each([
		[0, null],
		[1, "downloaded 1 part of Odyssey"],
		[4, "downloaded 4 parts of Odyssey"],
	])("%d downloaded parts read %s", (count, text) => {
		expect(partsSummary(count, "Odyssey")).toBe(text);
	});

	it.each([
		[0, 0, null],
		[1, 1, "added 1 part to 1 audiobook"],
		[3, 1, "added 3 parts to 1 audiobook"],
		[5, 2, "added 5 parts to 2 audiobooks"],
	])("%d parts added to %d books read %s", (added, grown, text) => {
		expect(playlistSummary(added, grown)).toBe(text);
	});
});
