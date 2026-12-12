import { describe, expect, it } from "vitest";
import { settledError } from "./service.ts";

describe("settledError", () => {
	const part = (status: string, error: string | null = null) => ({ status, error }) as const;

	it("counts failed parts out of the book's parts, worded by how many failed", () => {
		expect(settledError([part("error", "x")])).toBe("1 of 1 part failed to download; download again to retry it.");
		expect(settledError([part("error", "x"), part("ready"), part("ready")])).toBe(
			"1 of 3 parts failed to download; download again to retry it.",
		);
		expect(settledError([part("error", "x"), part("error", "y"), part("ready")])).toBe(
			"2 of 3 parts failed to download; download again to retry them.",
		);
	});

	it("counts parts whose earlier download stays, worded by how many", () => {
		expect(settledError([part("ready", "x")])).toBe(
			"1 of 1 part could not be downloaded again; its earlier download stays.",
		);
		expect(settledError([part("ready", "x"), part("ready")])).toBe(
			"1 of 2 parts could not be downloaded again; its earlier download stays.",
		);
		expect(settledError([part("ready", "x"), part("ready", "y")])).toBe(
			"2 of 2 parts could not be downloaded again; their earlier downloads stay.",
		);
		expect(settledError([part("ready")])).toBeNull();
	});
});
