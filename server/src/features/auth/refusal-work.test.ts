import { beforeAll, describe, expect, it, vi } from "vitest";
import { changePassword, insertAccount } from "./accounts.ts";
import { createAuthHarness, DJANGO_HASHES } from "./testing.ts";

// Every KDF call a sign-in makes, recorded with its parameters: Django's through node:crypto,
// Better Auth's through better-auth/crypto, whose hash and verify run the same scrypt.
const calls = vi.hoisted(() => [] as string[]);

vi.mock("node:crypto", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:crypto")>();
	const pbkdf2 = ((...args: Parameters<typeof actual.pbkdf2>) => {
		const [, , iterations, keylen, digest] = args;
		calls.push(`django pbkdf2 ${digest} ${iterations} ${keylen}`);
		return actual.pbkdf2(...args);
	}) as typeof actual.pbkdf2;
	const scrypt = ((...args: [string, string, number, { N: number; r: number; p: number }, never]) => {
		const [, , keylen, { N, r, p }] = args;
		calls.push(`django scrypt ${N} ${r} ${p} ${keylen}`);
		return actual.scrypt(...args);
	}) as unknown as typeof actual.scrypt;
	return { ...actual, default: { ...actual, pbkdf2, scrypt }, pbkdf2, scrypt };
});

vi.mock("better-auth/crypto", async (importOriginal) => {
	const actual = await importOriginal<typeof import("better-auth/crypto")>();
	return {
		...actual,
		hashPassword: (password: string) => {
			calls.push("better-auth scrypt");
			return actual.hashPassword(password);
		},
		verifyPassword: (data: { hash: string; password: string }) => {
			calls.push("better-auth scrypt");
			return actual.verifyPassword(data);
		},
	};
});

type Harness = Awaited<ReturnType<typeof createAuthHarness>>;

async function refusalWork(h: Harness, username: string): Promise<string[]> {
	calls.length = 0;
	const response = await h.app.request("/api/user/login/", {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({ username, password: "wrong" }),
	});
	expect(response.status).toBe(400);
	return [...calls].sort();
}

describe("refused sign-ins", () => {
	let h: Harness;

	beforeAll(async () => {
		h = await createAuthHarness();
		for (const [username, passwordHash] of [
			["django", DJANGO_HASHES.pbkdf2_sha256],
			["no-password", null],
			["better-auth", null],
		] as const) {
			await insertAccount(h.database.db, { username, passwordHash, isStaff: false, isSuperuser: false });
		}
		await changePassword(h.database, "better-auth", "something else");
	});

	it("run the same KDF calls with the same parameters, whatever the reason", async () => {
		// One Django KDF at Django 6.0's defaults and one Better Auth KDF, on every path.
		const expected = ["better-auth scrypt", "django pbkdf2 sha256 1200000 32"];
		expect(await refusalWork(h, "nobody")).toEqual(expected);
		expect(await refusalWork(h, "no-password")).toEqual(expected);
		expect(await refusalWork(h, "django")).toEqual(expected);
		expect(await refusalWork(h, "better-auth")).toEqual(expected);
		// A name Django could not store, refused before any lookup.
		expect(await refusalWork(h, "x".repeat(151))).toEqual(expected);
	});
});
