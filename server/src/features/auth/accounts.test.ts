import { eq, sql } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import { appUser, authAccount, authSession } from "../../shared/db/schema/index.ts";
import { AccountError, changePassword, ensureInitialAdmin, insertAccount, missingUserMessage } from "./accounts.ts";
import { CookieJar, createAuthHarness, DJANGO_HASHES, DJANGO_PASSWORD } from "./testing.ts";

type Harness = Awaited<ReturnType<typeof createAuthHarness>>;

const ENV = { APP_USERNAME: "ci", APP_PASSWORD: "ci-test-only", APP_OIDC_ISSUER: "" };
const OIDC_ENV = { ...ENV, APP_OIDC_ISSUER: "https://idp.example.com/" };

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
		expect(await ensureInitialAdmin(h.database, ENV)).toBe("created ci");
		expect(await ensureInitialAdmin(h.database, ENV)).toBe("already exists");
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
		expect(await ensureInitialAdmin(h.database, ENV)).toBe("already exists");
		expect(await h.database.db.select().from(appUser)).toHaveLength(1);
	});

	it("creates it with OIDC too, as the local sign-in fallback, and skips without APP_USERNAME", async () => {
		const oidc = await createAuthHarness({ APP_OIDC_ISSUER: "https://idp.example.com/" });
		expect(await ensureInitialAdmin(oidc.database, OIDC_ENV)).toBe("created ci");
		expect(await ensureInitialAdmin(oidc.database, OIDC_ENV)).toBe("fallback administrator ci exists");
		const message = await ensureInitialAdmin(h.database, { ...ENV, APP_USERNAME: null });
		expect(message).toBe("skipped, administrators come from the OIDC administrator group");
		expect(await h.database.db.select().from(appUser)).toHaveLength(0);
	});

	it("with OIDC, creates the named fallback beside another superuser and refuses a named ordinary account", async () => {
		await insertAccount(h.database.db, { username: "root", passwordHash: null, isStaff: true, isSuperuser: true });
		expect(await ensureInitialAdmin(h.database, OIDC_ENV)).toBe("created ci");
		const other = await createAuthHarness({ APP_OIDC_ISSUER: "https://idp.example.com/" });
		await insertAccount(other.database.db, { username: "root", passwordHash: null, isStaff: true, isSuperuser: true });
		await insertAccount(other.database.db, {
			username: "ci",
			passwordHash: DJANGO_HASHES.scrypt,
			isStaff: false,
			isSuperuser: false,
		});
		await expect(ensureInitialAdmin(other.database, OIDC_ENV)).rejects.toThrow(
			'APP_USERNAME "ci" is not an administrator, so it cannot be the password fallback',
		);
	});

	it("refuses when APP_USERNAME names an ordinary account", async () => {
		await insertAccount(h.database.db, { username: "ci", passwordHash: null, isStaff: false, isSuperuser: false });
		await expect(ensureInitialAdmin(h.database, ENV)).rejects.toThrow(AccountError);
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
		await changePassword(h.database, "viewer", "a new password");
		expect(await h.database.db.select().from(authSession).where(eq(authSession.userId, id))).toHaveLength(0);
		expect((await h.app.request("/api/ping/", { headers: { Cookie: jar.header() } })).status).toBe(403);
		expect((await login(h, "viewer", DJANGO_PASSWORD)).status).toBe(400);
		expect((await login(h, "viewer", "a new password")).status).toBe(204);
		const credentials = await h.database.db.select().from(authAccount).where(eq(authAccount.userId, id));
		expect(credentials).toHaveLength(1);
	});

	it("keeps the old password and every session when ending the sessions fails", async () => {
		await insertAccount(h.database.db, {
			username: "viewer",
			passwordHash: DJANGO_HASHES.pbkdf2_sha1,
			isStaff: false,
			isSuperuser: false,
		});
		const jar = new CookieJar().store(await login(h, "viewer", DJANGO_PASSWORD));
		await h.database.rows(sql`CREATE FUNCTION refuse_delete() RETURNS trigger LANGUAGE plpgsql AS
			$$ BEGIN RAISE EXCEPTION 'session store unavailable'; END $$`);
		await h.database.rows(
			sql`CREATE TRIGGER refuse_delete BEFORE DELETE ON auth_session FOR EACH ROW EXECUTE FUNCTION refuse_delete()`,
		);
		await expect(changePassword(h.database, "viewer", "a new password")).rejects.toThrow();
		await h.database.rows(sql`DROP TRIGGER refuse_delete ON auth_session`);
		// Nothing committed: the old password and its session work, the new password does not.
		expect((await h.app.request("/api/ping/", { headers: { Cookie: jar.header() } })).status).toBe(200);
		expect((await login(h, "viewer", "a new password")).status).toBe(400);
		expect((await login(h, "viewer", DJANGO_PASSWORD)).status).toBe(204);
	});

	it("never resolves a session a racing sign-in created with the old password after the reset", async () => {
		const id = await insertAccount(h.database.db, {
			username: "viewer",
			passwordHash: DJANGO_HASHES.pbkdf2_sha1,
			isStaff: false,
			isSuperuser: false,
		});
		const jar = new CookieJar().store(await login(h, "viewer", DJANGO_PASSWORD));
		const [session] = await h.database.db.select().from(authSession).where(eq(authSession.userId, id));
		if (!session) throw new Error("no session stored");
		expect(session.credentialDigest).toMatch(/^[0-9a-f]{64}$/);
		await changePassword(h.database, "viewer", "a new password");
		// The sign-in verified the old hash before the reset and inserts its session after the deletion.
		await h.database.db.insert(authSession).values({ ...session, id: undefined });
		expect((await h.app.request("/api/ping/", { headers: { Cookie: jar.header() } })).status).toBe(403);
		const fresh = new CookieJar().store(await login(h, "viewer", "a new password"));
		expect((await h.app.request("/api/ping/", { headers: { Cookie: fresh.header() } })).status).toBe(200);
	});

	it("gives an account without a usable password one", async () => {
		await insertAccount(h.database.db, {
			username: "oidc-user",
			passwordHash: DJANGO_HASHES.unusable,
			isStaff: false,
			isSuperuser: false,
		});
		expect((await login(h, "oidc-user", "fallback")).status).toBe(400);
		await changePassword(h.database, "oidc-user", "fallback");
		expect((await login(h, "oidc-user", "fallback")).status).toBe(204);
	});

	it("names the existing accounts for an unknown one, like change_password", async () => {
		await insertAccount(h.database.db, { username: "a", passwordHash: null, isStaff: false, isSuperuser: false });
		await insertAccount(h.database.db, { username: "b", passwordHash: null, isStaff: false, isSuperuser: false });
		await expect(changePassword(h.database, "c", "x")).rejects.toThrow(
			"Username 'c' does not exist. Available usernames are:\na, b",
		);
	});
});

describe("missingUserMessage", () => {
	it.each([
		[[], "Username 'c' does not exist. There are no usernames."],
		[["a"], "Username 'c' does not exist. Available username is:\na"],
		[["a", "b"], "Username 'c' does not exist. Available usernames are:\na, b"],
	])("names %j in the right form", (names, text) => {
		expect(missingUserMessage("c", names)).toBe(text);
	});
});
