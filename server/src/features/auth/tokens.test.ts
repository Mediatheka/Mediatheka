import { eq } from "drizzle-orm";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { apiToken, userGroup, userGroupMember } from "../../shared/db/schema/index.ts";
import { insertAccount } from "./accounts.ts";
import { CookieJar, createAuthHarness, DJANGO_HASHES, DJANGO_PASSWORD } from "./testing.ts";

type Harness = Awaited<ReturnType<typeof createAuthHarness>>;

// Keys as Django's Token.generate_key() writes them and the database migration carries them over into api_token.
const KEYS = {
	staff: "9944b09199c62bcf9418ad846dd0e4bbdfc6ee4b",
	member: "4d1b5f5e0a3c2b7e8f9a0b1c2d3e4f5a6b7c8d9e",
	viewer: "0123456789abcdef0123456789abcdef01234567",
} as const;

const CONSOLE = ["log", "info", "warn", "error", "debug"] as const;

describe("API tokens", () => {
	let h: Harness;
	const ids: Record<string, number> = {};
	const spies = CONSOLE.map((method) => vi.spyOn(console, method));

	beforeAll(async () => {
		h = await createAuthHarness();
		for (const [username, isStaff] of [
			["staff", true],
			["member", false],
			["viewer", false],
			["fresh", true],
		] as const) {
			ids[username] = await insertAccount(h.database.db, {
				username,
				passwordHash: DJANGO_HASHES.scrypt,
				isStaff,
				isSuperuser: false,
			});
		}
		const [admin] = await h.database.db.insert(userGroup).values({ name: "admin" }).returning();
		await h.database.db.insert(userGroupMember).values({ userId: ids.member ?? 0, groupId: admin?.id ?? 0 });
		await h.database.db.insert(apiToken).values(
			(["staff", "member", "viewer"] as const).map((username) => ({
				key: KEYS[username],
				created: new Date("2025-06-01T12:00:00Z"),
				userId: ids[username] ?? 0,
			})),
		);
		// Never logged: no console line of the whole suite carries a key.
		return () => {
			const lines = spies.flatMap((spy) => spy.mock.calls.map((call) => call.map(String).join(" ")));
			for (const line of lines) for (const key of Object.values(KEYS)) expect(line).not.toContain(key);
			for (const spy of spies) spy.mockRestore();
		};
	});

	const withToken = (key: string, init: RequestInit = {}) => ({
		...init,
		headers: { ...(init.headers as Record<string, string>), Authorization: `Token ${key}` },
	});

	it("authenticates a migrated token as its account", async () => {
		for (const username of ["staff", "member", "viewer"] as const) {
			const response = await h.app.request("/api/ping/", withToken(KEYS[username]));
			expect(response.status).toBe(200);
			const body = await response.json();
			expect(body).toEqual({ response: "pong", user: ids[username], version: "local", revision: "unknown" });
			// Never returned by any endpoint but the token endpoint.
			expect(JSON.stringify(body)).not.toContain(KEYS[username]);
		}
	});

	it("keeps the role: staff and the group admin pass admin-only routes, others get 403", async () => {
		for (const username of ["staff", "member"] as const) {
			expect((await h.app.request("/test/admin-only/", withToken(KEYS[username]))).status).toBe(200);
		}
		const viewer = await h.app.request("/test/admin-only/", withToken(KEYS.viewer));
		expect(viewer.status).toBe(403);
		expect(await viewer.json()).toEqual({ detail: "You do not have permission to perform this action." });
	});

	it("answers DRF's messages for unknown keys and malformed headers", async () => {
		const cases: [string, string][] = [
			["Token 0000000000000000000000000000000000000000", "Invalid token."],
			[`token ${KEYS.viewer.toUpperCase()}`, "Invalid token."],
			["Token", "Invalid token header. No credentials provided."],
			[`Token ${KEYS.viewer} extra`, "Invalid token header. Token string should not contain spaces."],
			["Token \u00ff", "Invalid token header. Token string should not contain invalid characters."],
			["Bearer abc", "Authentication credentials were not provided."],
		];
		for (const [authorization, detail] of cases) {
			const response = await h.app.request("/api/ping/", { headers: { Authorization: authorization } });
			expect(response.status, authorization).toBe(403);
			expect(await response.json()).toEqual({ detail });
		}
		// The keyword is case-insensitive and the separator any ASCII whitespace, as in DRF.
		const tab = await h.app.request("/api/ping/", { headers: { Authorization: `TOKEN\t${KEYS.viewer}` } });
		expect(tab.status).toBe(200);
	});

	it("exempts token requests from CSRF but still checks it on sessions", async () => {
		const unsafe = await h.app.request("/api/user/logout/", withToken(KEYS.viewer, { method: "POST" }));
		expect(unsafe.status).toBe(204);
		expect(unsafe.headers.getSetCookie()).toEqual([]);

		const login = await h.app.request("/api/user/login/", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ username: "viewer", password: DJANGO_PASSWORD }),
		});
		const jar = new CookieJar().store(login);
		// DRF tries the session first: a valid session without a CSRF token fails even beside a valid token.
		const session = await h.app.request(
			"/api/user/logout/",
			withToken(KEYS.viewer, { method: "POST", headers: { Cookie: jar.header() } }),
		);
		expect(session.status).toBe(403);
		expect(await session.json()).toEqual({ detail: "CSRF Failed: CSRF token missing." });
		// The token is still valid after the token logout.
		expect((await h.app.request("/api/ping/", withToken(KEYS.viewer))).status).toBe(200);
	});

	it("reads an existing token and creates one on first read", async () => {
		const existing = await h.app.request("/api/appsettings/token/", withToken(KEYS.staff));
		expect(existing.status).toBe(200);
		expect(await existing.json()).toEqual({ token: KEYS.staff });

		const fresh = await h.app.request("/api/user/login/", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ username: "fresh", password: DJANGO_PASSWORD }),
		});
		const jar = new CookieJar().store(fresh);
		const first = await h.app.request("/api/appsettings/token/", { headers: { Cookie: jar.header() } });
		expect(first.status).toBe(200);
		const { token } = (await first.json()) as { token: string };
		expect(token).toMatch(/^[0-9a-f]{40}$/);
		const again = await h.app.request("/api/appsettings/token/", { headers: { Cookie: jar.header() } });
		expect(await again.json()).toEqual({ token });
		const pong = await h.app.request("/api/ping/", withToken(token));
		expect(await pong.json()).toMatchObject({ user: ids.fresh });
	});

	it("revokes the token: the old key stops working and the next read creates a new one", async () => {
		const revoke = await h.app.request("/api/appsettings/token/", withToken(KEYS.member, { method: "DELETE" }));
		expect(revoke.status).toBe(204);
		expect(await revoke.text()).toBe("");
		expect(
			await h.database.db
				.select()
				.from(apiToken)
				.where(eq(apiToken.userId, ids.member ?? 0)),
		).toEqual([]);
		const old = await h.app.request("/api/ping/", withToken(KEYS.member));
		expect(await old.json()).toEqual({ detail: "Invalid token." });
		// Revoking again has nothing to delete.
		const login = await h.app.request("/api/user/login/", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ username: "member", password: DJANGO_PASSWORD }),
		});
		const jar = new CookieJar().store(login);
		const csrf = jar.cookies.get("csrftoken") ?? "";
		const twice = await h.app.request("/api/appsettings/token/", {
			method: "DELETE",
			headers: { Cookie: jar.header(), "X-CSRFToken": csrf },
		});
		expect(twice.status).toBe(204);
		const next = await h.app.request("/api/appsettings/token/", { headers: { Cookie: jar.header() } });
		const { token } = (await next.json()) as { token: string };
		expect(token).toMatch(/^[0-9a-f]{40}$/);
		expect(token).not.toBe(KEYS.member);
	});

	it("needs CSRF to revoke through a session", async () => {
		const login = await h.app.request("/api/user/login/", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ username: "staff", password: DJANGO_PASSWORD }),
		});
		const jar = new CookieJar().store(login);
		const response = await h.app.request("/api/appsettings/token/", {
			method: "DELETE",
			headers: { Cookie: jar.header() },
		});
		expect(response.status).toBe(403);
		expect(await response.json()).toEqual({ detail: "CSRF Failed: CSRF token missing." });
		expect((await h.app.request("/api/ping/", withToken(KEYS.staff))).status).toBe(200);
	});

	it("serves the token endpoint to admins only", async () => {
		for (const method of ["GET", "DELETE"]) {
			const viewer = await h.app.request("/api/appsettings/token/", withToken(KEYS.viewer, { method }));
			expect(viewer.status).toBe(403);
			expect(await viewer.json()).toEqual({ detail: "You do not have permission to perform this action." });
			const anonymous = await h.app.request("/api/appsettings/token/", { method });
			expect(anonymous.status).toBe(403);
			expect(await anonymous.json()).toEqual({ detail: "Authentication credentials were not provided." });
		}
		expect((await h.app.request("/api/ping/", withToken(KEYS.viewer))).status).toBe(200);
	});
});
