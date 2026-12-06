import { describe, expect, it } from "vitest";
import { isDjangoHash, verifyDjangoPassword } from "./django-password.ts";
import { DJANGO_HASHES, DJANGO_PASSWORD } from "./testing.ts";

describe("Django password hashes", () => {
	for (const format of ["pbkdf2_sha256", "pbkdf2_sha1", "scrypt"] as const) {
		it(`verifies ${format}`, () => {
			expect(isDjangoHash(DJANGO_HASHES[format])).toBe(true);
			expect(verifyDjangoPassword(DJANGO_HASHES[format], DJANGO_PASSWORD)).toBe(true);
			expect(verifyDjangoPassword(DJANGO_HASHES[format], `${DJANGO_PASSWORD} `)).toBe(false);
			expect(verifyDjangoPassword(DJANGO_HASHES[format], "")).toBe(false);
		});
	}

	it("never matches an unusable password", () => {
		expect(isDjangoHash(DJANGO_HASHES.unusable)).toBe(true);
		expect(verifyDjangoPassword(DJANGO_HASHES.unusable, DJANGO_PASSWORD)).toBe(false);
		expect(verifyDjangoPassword("!", "")).toBe(false);
	});

	it("rejects formats Django cannot have written here", () => {
		expect(isDjangoHash("md5$salt$abc")).toBe(false);
		expect(verifyDjangoPassword("md5$salt$abc", "x")).toBe(false);
		expect(isDjangoHash("0123abcd:ffee")).toBe(false);
	});
});
