import { describe, expect, it } from "vitest";
import { formatBytes, formatRate } from "./units.ts";

describe("formatBytes", () => {
	it.each([
		[0, "0 B"],
		[999, "999 B"],
		[999.6, "1.0 kB"],
		[1000, "1.0 kB"],
		[1024, "1.0 kB"],
		[1024 * 1024, "1.0 MB"],
		[120_500_000, "120.5 MB"],
		[999_960, "1.0 MB"],
		[2_500_000_000, "2.5 GB"],
		[3_210_000_000_000, "3.2 TB"],
	])("%d bytes is %s", (bytes, text) => {
		expect(formatBytes(bytes)).toBe(text);
	});
});

describe("formatRate", () => {
	it.each([
		[512.4, "512 B/s"],
		[45_000, "45.0 kB/s"],
		[3_200_000, "3.2 MB/s"],
		[1_500_000_000, "1.5 GB/s"],
	])("%d bytes per second is %s", (rate, text) => {
		expect(formatRate(rate)).toBe(text);
	});
});
