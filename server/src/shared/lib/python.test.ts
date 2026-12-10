import { describe, expect, it } from "vitest";
import { durationString, isoFromEpoch } from "./format.ts";
import { pageWindow } from "./pagination.ts";
import { casefold, compareStr, parseInt10, QueryDict, quotePlus, round, split, strip } from "./python.ts";
import { matchChannelTitles } from "./title-match.ts";

describe("python semantics", () => {
	it("strips and splits on Python's whitespace", () => {
		expect(strip("\x1c a b\x85")).toBe("a b");
		expect(strip("\ufeffa")).toBe("\ufeffa");
		expect(split("  a\tb\u3000c ")).toEqual(["a", "b", "c"]);
		expect(split("   ")).toEqual([]);
	});

	it("parses int() literals", () => {
		expect(parseInt10(" -1_000 ")).toBe(-1000);
		expect(parseInt10("5.0")).toBeNull();
		expect(parseInt10("")).toBeNull();
	});

	it("encodes like QueryDict.urlencode", () => {
		expect(quotePlus("a b~*/ü")).toBe("a+b~%2A%2F%C3%BC");
		const query = new QueryDict("?a=1&page=2&b=x+y&a=3&page=4");
		expect(query.get("page")).toBe("4");
		expect(query.without("page").urlencode()).toBe("a=1&a=3&b=x+y");
	});
});

describe("Django formats", () => {
	it("writes epoch seconds as isoformat", () => {
		expect(isoFromEpoch(1767225600)).toBe("2026-01-01T00:00:00+00:00");
		expect(isoFromEpoch(0)).toBe("1970-01-01T00:00:00+00:00");
	});

	it("writes durations like get_duration_str", () => {
		expect(durationString(0)).toBe("NA");
		expect(durationString(450)).toBe("7m 30s");
		expect(durationString(3605)).toBe("1h 05s");
		expect(durationString(90061.9)).toBe("1d 01h 01m 01s");
		expect(() => durationString(0.5)).toThrow();
	});
});

describe("pagination", () => {
	const window = (search: string, size = 10) => pageWindow(new QueryDict(search), size);

	it("pages like Pagination", () => {
		const page = window("?page=7&x=1");
		expect(page.offset).toBe(60);
		expect(page.finish(100)).toEqual({
			page_size: 10,
			page_from: 60,
			prev_pages: [2, 3, 4, 5, 6],
			current_page: 7,
			max_hits: false,
			params: "x=1",
			last_page: 10,
			next_pages: [8, 9],
			total_hits: 100,
		});
		expect(window("").finish(20_000)).toMatchObject({ max_hits: true, total_hits: 10000, last_page: 1000 });
	});

	it("fails where Django fails", () => {
		expect(() => window("?page=")).toThrow();
		expect(() => window("?page=-1")).toThrow();
		expect(() => window("?page=1002", 10)).toThrow("Page exceeds the 10000-result window.");
	});
});

describe("round", () => {
	// Expected values from CPython 3.14: round() is half to even on the exact binary value.
	it.each([
		[0.125, 2, 0.12],
		[0.375, 2, 0.38],
		[2.675, 2, 2.67],
		[0.015, 2, 0.01],
		[0.025, 2, 0.03],
		[0.029411764815449715, 2, 0.03],
		[1e-20, 2, 0],
		[2.5, 0, 2],
		[3.5, 0, 4],
		[0.5, 0, 0],
		[1.5, 0, 2],
		[-2.5, 0, -2],
	])("round(%s, %s) is %s", (value, ndigits, expected) => {
		expect(round(value, ndigits)).toBe(expected);
	});
});

describe("casefold and compareStr", () => {
	it("folds like str.casefold()", () => {
		expect(casefold("Straße ΣΑΣ")).toBe("strasse σασ");
	});

	it("orders by code point like Python", () => {
		expect(compareStr("\u{1F600}", "\uFF00")).toBeGreaterThan(0);
		expect(compareStr("a", "ab")).toBeLessThan(0);
		expect(compareStr("b", "a")).toBeGreaterThan(0);
		expect(compareStr("x", "x")).toBe(0);
	});
});

describe("channel title matches", () => {
	it("matches Unicode word characters and returns browser string offsets", async () => {
		expect(await matchChannelTitles("^\\W+$", ["東京", "\u0301", "!?"])).toEqual([null, null, [0, 2]]);
		expect(await matchChannelTitles("(?P<word>go)(?P=word)", ["😀gogo"])).toEqual([[2, 6]]);
	});

	it("handles inherited verbose, case-insensitive patterns", async () => {
		const pattern = "(?ix)\\b(?:\n    (?:mini)?boat\\w* | fish\\w*   # water\n  | landing\\s+craft\n)\\b";
		expect(await matchChannelTitles(pattern, ["My Miniboat build", "Landing  Craft review", "Helmet"])).toEqual([
			[3, 11],
			[0, 14],
			null,
		]);
		expect(await matchChannelTitles("(?x)^a{1, 2}$", ["aa", "a{1,2}", "a{1, 2}"])).toEqual([[0, 2], null, null]);
	});

	it("validates syntax even for an empty list", async () => {
		await expect(matchChannelTitles(".", ["x"], AbortSignal.abort())).rejects.toThrow();
		await expect(matchChannelTitles("(", [])).rejects.toThrow(SyntaxError);
		await expect(matchChannelTitles("(?L)a", [])).rejects.toThrow(SyntaxError);
	});
});
