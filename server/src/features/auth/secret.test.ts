import { createHash, createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import { createApp } from "../../app.ts";
import { authSecret, authSession } from "../../shared/db/schema/index.ts";
import { insertAccount } from "./accounts.ts";
import { loadAuthSecret } from "./secret.ts";
import { createAuthService } from "./service.ts";
import { CookieJar, createAuthHarness, DJANGO_HASHES, DJANGO_PASSWORD, SETTINGS } from "./testing.ts";

function sign(key: string, token: string): string {
	return createHmac("sha256", key).update(token).digest("base64");
}

describe("the session signing secret", () => {
	it("is generated, not derived from APP_PASSWORD, and signs the session cookie", async () => {
		const h = await createAuthHarness();
		await insertAccount(h.database.db, {
			username: "viewer",
			passwordHash: DJANGO_HASHES.scrypt,
			isStaff: false,
			isSuperuser: false,
		});
		const response = await h.app.request("/api/user/login/", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ username: "viewer", password: DJANGO_PASSWORD }),
		});
		expect(response.status).toBe(204);
		const cookie = decodeURIComponent(new CookieJar().store(response).cookies.get("sessionid") ?? "");
		const dot = cookie.lastIndexOf(".");
		const [token, signature] = [cookie.slice(0, dot), cookie.slice(dot + 1)];
		const [row] = await h.database.db.select().from(authSecret);
		expect(row?.value).toMatch(/^[0-9a-f]{64}$/);
		expect(signature).toBe(sign(row?.value ?? "", token));
		const passwordDigest = createHash("sha256").update(SETTINGS.APP_PASSWORD).digest("hex");
		expect(row?.value).not.toBe(passwordDigest);
		expect(signature).not.toBe(sign(passwordDigest, token));
	});

	it("survives a restart, so sessions stay valid across processes", async () => {
		const h = await createAuthHarness();
		await insertAccount(h.database.db, {
			username: "viewer",
			passwordHash: DJANGO_HASHES.scrypt,
			isStaff: false,
			isSuperuser: false,
		});
		const response = await h.app.request("/api/user/login/", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ username: "viewer", password: DJANGO_PASSWORD }),
		});
		const jar = new CookieJar().store(response);
		// A second process on the same database: a new service, the same secret.
		const restarted = createApp({
			build: { version: "local", revision: "unknown" },
			start: "s2",
			auth: createAuthService(h.database, SETTINGS),
		});
		const pong = await restarted.request("/api/ping/", { headers: { Cookie: jar.header() } });
		expect(pong.status).toBe(200);
		expect(await loadAuthSecret(h.database)).toBe((await h.database.db.select().from(authSecret))[0]?.value);
	});

	it("drops sessions signed before the secret existed when it is first generated", async () => {
		const h = await createAuthHarness();
		const userId = await insertAccount(h.database.db, {
			username: "viewer",
			passwordHash: null,
			isStaff: false,
			isSuperuser: false,
		});
		await h.database.db.delete(authSecret);
		await h.database.db.insert(authSession).values({ token: "old", userId, expiresAt: new Date(Date.now() + 60_000) });
		const first = await loadAuthSecret(h.database);
		expect(await h.database.db.select().from(authSession)).toEqual([]);
		// Later loads keep the secret and every session.
		await h.database.db.insert(authSession).values({ token: "new", userId, expiresAt: new Date(Date.now() + 60_000) });
		expect(await loadAuthSecret(h.database)).toBe(first);
		expect(await h.database.db.select().from(authSession)).toHaveLength(1);
	});
});
