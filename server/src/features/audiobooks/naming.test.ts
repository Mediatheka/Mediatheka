import { describe, expect, it } from "vitest";
import { bookFolder, numberWidth, partFileId, partFileName, sanitizeSegment, UNKNOWN_AUTHOR } from "./naming.ts";

const ID = "a-B_c1234Xy";

const book = { title: "Blindsight", author: "Peter Watts", narrator: null, series: null, volume: null, year: null };

describe("sanitizeSegment", () => {
	it.each([
		["AC/DC: Live", "AC-DC Live"],
		["a\\b|c", "a-b-c"],
		['What? "Why" <not> *now*', "What Why not now"],
		["{Narrator} braces", "(Narrator) braces"],
		["  many\t\nspaces  ", "many spaces"],
		["...hidden", "hidden"],
		["ends with dots...", "ends with dots"],
		["con", "con_"],
		["LPT1.txt", "LPT1.txt_"],
		["Cafe\u0301", "Café"],
		["\u0000\u001f", "fallback"],
		["", "fallback"],
		["../..", "fallback"],
	])("%j becomes %j", (input, expected) => {
		expect(sanitizeSegment(input, "fallback")).toBe(expected);
	});

	it("cuts long names at a whole character within the byte limit", () => {
		const out = sanitizeSegment("ä".repeat(200), "x", 101);
		expect(new TextEncoder().encode(out).length).toBeLessThanOrEqual(101);
		expect(out).toBe("ä".repeat(50));
	});
});

describe("bookFolder", () => {
	it.each([
		[book, "Peter Watts/Blindsight"],
		[{ ...book, year: 2006, narrator: "Zachary Reed" }, "Peter Watts/2006 - Blindsight {Zachary Reed}"],
		[
			{ ...book, title: "Sinister Magic", author: "Lindsay Buroker", series: "Death Before Dragons", volume: "1" },
			"Lindsay Buroker/Death Before Dragons/Vol 1 - Sinister Magic",
		],
		[{ ...book, series: "Firefall", volume: "1.5", year: 2014 }, "Peter Watts/Firefall/Vol 1.5 - 2014 - Blindsight"],
		// A volume without a series has no place to count in.
		[{ ...book, volume: "3" }, "Peter Watts/Blindsight"],
		[{ ...book, author: null }, `${UNKNOWN_AUTHOR}/Blindsight`],
		[{ ...book, author: "../..", title: "a/b" }, `${UNKNOWN_AUTHOR}/a-b`],
		[{ ...book, narrator: "{X}" }, "Peter Watts/Blindsight {(X)}"],
	])("%j", (input, expected) => {
		expect(bookFolder(input)).toBe(expected);
	});

	it("keeps the folder name within 240 bytes, narrator included", () => {
		const name = bookFolder({ ...book, title: "T".repeat(400), narrator: "N".repeat(100), year: 2001 }).split("/")[1];
		expect(new TextEncoder().encode(name).length).toBeLessThanOrEqual(240);
		expect(name).toMatch(/^2001 - T+ \{N{60}\}$/);
	});
});

describe("part files", () => {
	it("pads playlists to three digits, lists to two, and grows only past that", () => {
		expect(numberWidth("playlist", 1)).toBe(3);
		expect(numberWidth("playlist", 999)).toBe(3);
		expect(numberWidth("playlist", 1000)).toBe(4);
		expect(numberWidth("list", 9)).toBe(2);
		expect(numberWidth("list", 100)).toBe(3);
	});

	it("names parts by number and title, and a single part after the book", () => {
		expect(partFileName(book, "playlist", { position: 7, title: "Chapter: Seven?", youtubeId: ID }, 12)).toBe(
			"007 - Chapter Seven [a-B_c1234Xy].m4a",
		);
		expect(partFileName(book, "list", { position: 2, title: null, youtubeId: ID }, 3)).toBe(
			"02 - Part 2 [a-B_c1234Xy].m4a",
		);
		expect(partFileName(book, "video", { position: 1, title: "Full audiobook", youtubeId: ID }, 1)).toBe(
			"Blindsight [a-B_c1234Xy].m4a",
		);
		expect(partFileName(book, "playlist", { position: 1, title: "Episode 1", youtubeId: ID }, 1)).toBe(
			"001 - Episode 1 [a-B_c1234Xy].m4a",
		);
	});

	it("reads the video ID back from a part file name, and nothing else", () => {
		const name = partFileName(book, "list", { position: 3, title: "[aaaaaaaaaa1] decoy", youtubeId: ID }, 4);
		expect(partFileId(name)).toBe(ID);
		expect(partFileId("cover.jpg")).toBeNull();
		expect(partFileId("01 - Old name.m4a")).toBeNull();
	});
});
