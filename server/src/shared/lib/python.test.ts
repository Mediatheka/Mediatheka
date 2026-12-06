import { describe, expect, it } from "vitest";
import { durationString, isoFromEpoch } from "./format.ts";
import { pageWindow } from "./pagination.ts";
import { parseInt10, QueryDict, quotePlus, split, strip } from "./python.ts";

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
