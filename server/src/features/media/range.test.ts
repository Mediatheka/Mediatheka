import { describe, expect, it } from "vitest";
import { parseRange } from "./range.ts";

// Expectations from backend/common/src/streaming.py and its tests (common/tests/test_streaming.py).
describe("parseRange", () => {
	it("serves the whole file without a usable single byte range", () => {
		for (const header of [
			undefined,
			"",
			"bytes",
			"items=0-1",
			"bytes 0-1",
			"bytes=0-1,4-5",
			"bytes=0-1-2",
			"bytes=-",
			"bytes=a-1",
			"bytes=1-b",
			"bytes=+1-2",
			"bytes=0x1-2",
			"bytes=١-٢",
		]) {
			expect(parseRange(header, 4096), String(header)).toBeNull();
		}
	});

	it("resolves bounded, open and suffix ranges to inclusive offsets", () => {
		expect(parseRange("bytes=0-99", 4096)).toEqual({ start: 0, end: 99 });
		expect(parseRange("BYTES= 4000- ", 4096)).toEqual({ start: 4000, end: 4095 });
		expect(parseRange("bytes=4000-999999", 4096)).toEqual({ start: 4000, end: 4095 });
		expect(parseRange("bytes=-100", 4096)).toEqual({ start: 3996, end: 4095 });
		expect(parseRange("bytes=-99999", 4096)).toEqual({ start: 0, end: 4095 });
		expect(parseRange("bytes=7-7", 4096)).toEqual({ start: 7, end: 7 });
	});

	it("refuses ranges outside the file as 416", () => {
		expect(parseRange("bytes=4096-", 4096)).toBe("unsatisfiable");
		expect(parseRange("bytes=5000-6000", 4096)).toBe("unsatisfiable");
		expect(parseRange("bytes=10-2", 4096)).toBe("unsatisfiable");
		expect(parseRange("bytes=-0", 4096)).toBe("unsatisfiable");
		expect(parseRange("bytes=-10", 0)).toBe("unsatisfiable");
		expect(parseRange("bytes=0-", 0)).toBe("unsatisfiable");
		expect(parseRange("bytes=99999999999999999999999-", 4096)).toBe("unsatisfiable");
	});

	it("answers Django's own streaming cases alike", () => {
		// backend/common/tests/test_src/test_streaming.py
		const ranges: [string, number, [number, number]][] = [
			["bytes=0-0", 1000, [0, 0]],
			["bytes=0-499", 1000, [0, 499]],
			["bytes=500-", 1000, [500, 999]],
			["bytes=-500", 1000, [500, 999]],
			["bytes=-2000", 1000, [0, 999]],
			["bytes=900-1200", 1000, [900, 999]],
			["Bytes=1-2", 1000, [1, 2]],
		];
		for (const [header, size, [start, end]] of ranges) expect(parseRange(header, size)).toEqual({ start, end });
		for (const header of [
			undefined,
			"",
			"items=0-1",
			"bytes=",
			"bytes=-",
			"bytes=invalid-1",
			"bytes=1-invalid",
			"bytes=1-2-3",
			"bytes=0-1,2-3",
		]) {
			expect(parseRange(header, 1000)).toBeNull();
		}
		const refused: [string, number][] = [
			["bytes=1000-", 1000],
			["bytes=500-499", 1000],
			["bytes=-0", 1000],
			["bytes=0-0", 0],
			["bytes=-1", 0],
		];
		for (const [header, size] of refused) expect(parseRange(header, size)).toBe("unsatisfiable");
	});

	it("addresses offsets beyond 4 GiB exactly", () => {
		const size = 5 * 2 ** 30;
		expect(parseRange("bytes=4294967296-4294967300", size)).toEqual({ start: 2 ** 32, end: 2 ** 32 + 4 });
		expect(parseRange("bytes=-16", size)).toEqual({ start: size - 16, end: size - 1 });
	});
});
