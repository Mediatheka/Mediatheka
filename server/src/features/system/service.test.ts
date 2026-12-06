import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { readBuildIdentity } from "./service.ts";

describe("readBuildIdentity", () => {
	let dir: string;
	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "build-identity-"));
	});
	afterEach(() => rmSync(dir, { recursive: true, force: true }));

	it("reports local and unknown outside a published build", () => {
		expect(readBuildIdentity(dir)).toEqual({ version: "local", revision: "unknown" });
	});

	it("reads the image's identity file", () => {
		const revision = "a".repeat(40);
		writeFileSync(join(dir, "build-identity.json"), JSON.stringify({ version: "v2026.12.06.2042", revision }));
		expect(readBuildIdentity(dir)).toEqual({ version: "v2026.12.06.2042", revision });
	});

	it("stops on a malformed identity file", () => {
		writeFileSync(join(dir, "build-identity.json"), "{");
		expect(() => readBuildIdentity(dir)).toThrow(/build-identity\.json/);
		writeFileSync(join(dir, "build-identity.json"), JSON.stringify({ version: 1 }));
		expect(() => readBuildIdentity(dir)).toThrow(/build-identity\.json/);
	});
});
