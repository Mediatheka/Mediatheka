import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import { appUser, authAccount, authSession } from "../../shared/db/schema/index.ts";
import { AccountError, changePassword, ensureInitialAdmin, insertAccount } from "./accounts.ts";
import { CookieJar, createAuthHarness, DJANGO_HASHES, DJANGO_PASSWORD } from "./testing.ts";

type Harness = Awaited<ReturnType<typeof createAuthHarness>>;

const ENV = { APP_USERNAME: "ci", APP_PASSWORD: "ci-test-only", APP_OIDC_ISSUER: "" };

async function login(h: Harness, username: string, password: string) {
	return h.app.request("/api/user/login/", {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({ username, password }),
	});
}

describe("initial administrator", () => {
	let h: Harness;
	beforeEach(async () => {
		h = await createAuthHarness();
	});

	it("creates APP_USERNAME as superuser and staff once, signing in with APP_PASSWORD", async () => {
		expect(await ensureInitialAdmin(h.database, h.service.auth, ENV)).toBe("new superuser with name ci created");
		expect(await ensureInitialAdmin(h.database, h.service.auth, ENV)).toBe("superuser already created");
		const rows = await h.database.db.select().from(appUser);
		expect(rows).toHaveLength(1);
		expect(rows[0]).toMatchObject({
			username: "ci",
			name: "ci",
			isStaff: true,
			isSuperuser: true,
			email: `user-${rows[0]?.id}@accounts.invalid`,
		});
		const response = await login(h, "ci", "ci-test-only");
		expect(response.status).toBe(204);
		const pong = await h.app.request("/test/admin-only/", {
			headers: { Cookie: new CookieJar().store(response).header() },
		});
		expect(pong.status).toBe(200);
	});

	it("leaves a converted database with a superuser alone, whatever APP_USERNAME says", async () => {
		await insertAccount(h.database.db, {
			username: "robin",
			passwordHash: DJANGO_HASHES.pbkdf2_sha256,
			isStaff: true,
			isSuperuser: true,
		});
		expect(await ensureInitialAdmin(h.database, h.service.auth, ENV)).toBe("superuser already created");
		expect(await h.database.db.select().from(appUser)).toHaveLength(1);
	});

	it("skips with OIDC, as envcheck does", async () => {
		const message = await ensureInitialAdmin(h.database, h.service.auth, {
			...ENV,
			APP_OIDC_ISSUER: "https://idp.example.com/",
		});
		expect(message).toBe("skipped, admins come from the OIDC admin group");
		expect(await h.database.db.select().from(appUser)).toHaveLength(0);
	});

	it("refuses when APP_USERNAME names an ordinary account", async () => {
		await insertAccount(h.database.db, { username: "ci", passwordHash: null, isStaff: false, isSuperuser: false });
		await expect(ensureInitialAdmin(h.database, h.service.auth, ENV)).rejects.toThrow(AccountError);
	});
});

describe("offline password reset", () => {
	let h: Harness;
	beforeEach(async () => {
		h = await createAuthHarness();
	});

	it("replaces a Django hash and ends the account's sessions", async () => {
		const id = await insertAccount(h.database.db, {
			username: "viewer",
			passwordHash: DJANGO_HASHES.pbkdf2_sha1,
			isStaff: false,
			isSuperuser: false,
		});
		const before = await login(h, "viewer", DJANGO_PASSWORD);
		expect(before.status).toBe(204);
		const jar = new CookieJar().store(before);
		await changePassword(h.database, h.service.auth, "viewer", "a new password");
		expect(await h.database.db.select().from(authSession).where(eq(authSession.userId, id))).toHaveLength(0);
		expect((await h.app.request("/api/ping/", { headers: { Cookie: jar.header() } })).status).toBe(403);
		expect((await login(h, "viewer", DJANGO_PASSWORD)).status).toBe(400);
		expect((await login(h, "viewer", "a new password")).status).toBe(204);
		const credentials = await h.database.db.select().from(authAccount).where(eq(authAccount.userId, id));
		expect(credentials).toHaveLength(1);
	});

	it("gives an account without a usable password one", async () => {
		await insertAccount(h.database.db, {
			username: "oidc-user",
			passwordHash: DJANGO_HASHES.unusable,
			isStaff: false,
			isSuperuser: false,
		});
		expect((await login(h, "oidc-user", "fallback")).status).toBe(400);
		await changePassword(h.database, h.service.auth, "oidc-user", "fallback");
		expect((await login(h, "oidc-user", "fallback")).status).toBe(204);
	});

	it("names the existing accounts for an unknown one, like change_password", async () => {
		await insertAccount(h.database.db, { username: "a", passwordHash: null, isStaff: false, isSuperuser: false });
		await insertAccount(h.database.db, { username: "b", passwordHash: null, isStaff: false, isSuperuser: false });
		await expect(changePassword(h.database, h.service.auth, "c", "x")).rejects.toThrow(
			"Username 'c' does not exist. Available username(s) are:\na, b",
		);
	});
});
