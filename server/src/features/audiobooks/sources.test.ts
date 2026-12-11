import { describe, expect, it } from "vitest";
import { inReadingOrder, LinkError, newEntries, parseLinks } from "./sources.ts";

const A = "aaaaaaaaaaa";
const B = "bbbbbbbbbbb";
const PL = "PLx7f2HP0fmeNd0R3W3kT0lRWQnkPbSfS2";

describe("parseLinks", () => {
	it.each([
		[`https://www.youtube.com/watch?v=${A}&t=10`, { kind: "video", videoIds: [A] }],
		[`youtu.be/${A}`, { kind: "video", videoIds: [A] }],
		[`https://m.youtube.com/shorts/${A}`, { kind: "video", videoIds: [A] }],
		[A, { kind: "video", videoIds: [A] }],
		[`https://www.youtube.com/watch?v=${A}&list=${PL}`, { kind: "video", videoIds: [A] }],
		[`https://www.youtube.com/playlist?list=${PL}`, { kind: "playlist", playlistId: PL }],
		[PL, { kind: "playlist", playlistId: PL }],
		[`${A}\nhttps://youtu.be/${B}  ${A}`, { kind: "list", videoIds: [A, B] }],
	])("%s", (input, expected) => {
		expect(parseLinks(input)).toEqual(expected);
	});

	it.each([
		["", "at least one"],
		["https://example.com/watch?v=aaaaaaaaaaa", "Not a YouTube"],
		["https://www.youtube.com/@channel", "Not a YouTube"],
		[`${PL} ${A}`, "without other links"],
		[Array(501).fill(A).join(" "), "At most 500"],
	])("refuses %j", (input, message) => {
		expect(() => parseLinks(input)).toThrow(LinkError);
		expect(() => parseLinks(input)).toThrow(message);
	});
});

describe("part order", () => {
	const playlist = [{ id: "e3" }, { id: "e2" }, { id: "e1" }];

	it("reads a playlist as listed or reversed", () => {
		expect(inReadingOrder(playlist, "playlist").map((entry) => entry.id)).toEqual(["e3", "e2", "e1"]);
		expect(inReadingOrder(playlist, "reversed").map((entry) => entry.id)).toEqual(["e1", "e2", "e3"]);
	});

	it("appends only new videos, in reading order, wherever the playlist added them", () => {
		// Newest first: two new episodes appear at the top.
		const grown = [{ id: "e5" }, { id: "e4" }, ...playlist];
		expect(newEntries(["e1", "e2", "e3"], grown, "reversed").map((entry) => entry.id)).toEqual(["e4", "e5"]);
		// Oldest first: new episodes appear at the end.
		expect(newEntries(["e3", "e2", "e1"], [...playlist, { id: "e0" }, { id: "e0" }], "playlist")).toEqual([
			{ id: "e0" },
		]);
		expect(newEntries(["e1", "e2", "e3"], playlist, "playlist")).toEqual([]);
	});
});
