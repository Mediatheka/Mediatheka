import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { countOf, plural } from "./plural.ts";

describe("plural", () => {
	it.each([
		[0, "videos"],
		[1, "video"],
		[2, "videos"],
		[21, "videos"],
		[1.5, "videos"],
	])("%d takes %s", (count, word) => {
		expect(plural(count, "video", "videos")).toBe(word);
	});

	it("writes the count with its word", () => {
		expect([0, 1, 3].map((count) => countOf(count, "entry", "entries"))).toEqual(["0 entries", "1 entry", "3 entries"]);
	});
});

it('no text the server writes says "video(s)": every count picks its form', () => {
	const root = fileURLToPath(new URL("../../", import.meta.url));
	const sources = readdirSync(root, { recursive: true, encoding: "utf8" }).filter(
		(path) => path.endsWith(".ts") && !path.endsWith(".test.ts") && !path.includes("testing"),
	);
	expect(sources.length).toBeGreaterThan(100);
	const found = sources.flatMap((path) =>
		readFileSync(join(root, path), "utf8")
			.split("\n")
			.filter((line) => /[a-z]\(s\)[\s.,:;'"`]/.test(line) && !/^\s*(\/\/|\*|\/\*)/.test(line))
			.map((line) => `${path}: ${line.trim()}`),
	);
	expect(found).toEqual([]);
});
