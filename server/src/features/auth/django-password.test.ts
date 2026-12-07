import { pbkdf2Sync } from "node:crypto";
import { describe, expect, it } from "vitest";
import { isDjangoHash, verifyDjangoPassword } from "./django-password.ts";
import { DJANGO_HASHES, DJANGO_PASSWORD } from "./testing.ts";

// A cheap hash in Django's pbkdf2_sha256 encoding for the format checks.
const SALT = "FdcjKU07xXVnwm4vI0Amr5";
const KEY = pbkdf2Sync(DJANGO_PASSWORD, SALT, 1000, 32, "sha256");
const CHEAP = `pbkdf2_sha256$1000$${SALT}$${KEY.toString("base64")}`;

describe("Django password hashes", () => {
	for (const format of ["pbkdf2_sha256", "pbkdf2_sha1", "scrypt"] as const) {
		it(`verifies ${format}`, async () => {
			expect(isDjangoHash(DJANGO_HASHES[format])).toBe(true);
			expect(await verifyDjangoPassword(DJANGO_HASHES[format], DJANGO_PASSWORD)).toBe(true);
			expect(await verifyDjangoPassword(DJANGO_HASHES[format], `${DJANGO_PASSWORD} `)).toBe(false);
			expect(await verifyDjangoPassword(DJANGO_HASHES[format], "")).toBe(false);
		});
	}

	it("never matches an unusable password", async () => {
		expect(isDjangoHash(DJANGO_HASHES.unusable)).toBe(true);
		expect(await verifyDjangoPassword(DJANGO_HASHES.unusable, DJANGO_PASSWORD)).toBe(false);
		expect(await verifyDjangoPassword("!", "")).toBe(false);
	});

	it("rejects formats Django cannot have written here", async () => {
		expect(isDjangoHash("md5$salt$abc")).toBe(false);
		expect(await verifyDjangoPassword("md5$salt$abc", "x")).toBe(false);
		expect(isDjangoHash("0123abcd:ffee")).toBe(false);
	});

	it("compares the whole canonical encoding, so a truncated key verifies nothing", async () => {
		expect(await verifyDjangoPassword(CHEAP, DJANGO_PASSWORD)).toBe(true);
		const truncated = `pbkdf2_sha256$1000$${SALT}$${KEY.subarray(0, 4).toString("base64")}`;
		expect(await verifyDjangoPassword(truncated, DJANGO_PASSWORD)).toBe(false);
		// A sha1-length key under sha256, leading zeros and missing base64 padding are not Django's encoding.
		const short = `pbkdf2_sha256$1000$${SALT}$${KEY.subarray(0, 20).toString("base64")}`;
		expect(await verifyDjangoPassword(short, DJANGO_PASSWORD)).toBe(false);
		expect(await verifyDjangoPassword(CHEAP.replace("$1000$", "$01000$"), DJANGO_PASSWORD)).toBe(false);
		expect(await verifyDjangoPassword(CHEAP.replace(/=$/, ""), DJANGO_PASSWORD)).toBe(false);
	});

	it("fails closed on parameters the KDF refuses instead of throwing", async () => {
		const key = Buffer.alloc(64).toString("base64");
		for (const hash of [
			`pbkdf2_sha256$0$${SALT}$${KEY.toString("base64")}`,
			`pbkdf2_sha256$99999999999999999999$${SALT}$${KEY.toString("base64")}`,
			`pbkdf2_sha256$1000$$${KEY.toString("base64")}`,
			`scrypt$3$salt$8$1$${key}`,
			`scrypt$0$salt$8$1$${key}`,
			`scrypt$16384$salt$0$1$${key}`,
			// Needs 1 TiB, beyond the 32 MiB Django's hashlib.scrypt allows too.
			`scrypt$1073741824$salt$8$1$${key}`,
		]) {
			await expect(verifyDjangoPassword(hash, DJANGO_PASSWORD)).resolves.toBe(false);
		}
	});

	it("leaves the event loop free while the KDF runs", async () => {
		const order: string[] = [];
		setImmediate(() => order.push("event loop"));
		await verifyDjangoPassword(DJANGO_HASHES.pbkdf2_sha256, DJANGO_PASSWORD).then(() => order.push("verified"));
		expect(order).toEqual(["event loop", "verified"]);
	});

	it("verifies many concurrent sign-ins through the bounded pool", async () => {
		const results = await Promise.all(
			Array.from({ length: 9 }, (_, i) => verifyDjangoPassword(CHEAP, i % 3 === 0 ? "wrong" : DJANGO_PASSWORD)),
		);
		expect(results).toEqual(Array.from({ length: 9 }, (_, i) => i % 3 !== 0));
	});
});
