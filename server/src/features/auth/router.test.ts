import { desc, eq, like } from "drizzle-orm";
import { beforeAll, describe, expect, it } from "vitest";
import { appUser, authSession, runtimeValue, userGroup, userGroupMember } from "../../shared/db/schema/index.ts";
import { changePassword, insertAccount } from "./accounts.ts";
import { CookieJar, createAuthHarness, DJANGO_HASHES, DJANGO_PASSWORD } from "./testing.ts";

type Harness = Awaited<ReturnType<typeof createAuthHarness>>;

const JSON_HEADERS = { "Content-Type": "application/json" };

async function login(h: Harness, username: string, password: string, extra: Record<string, unknown> = {}) {
	return h.app.request("/api/user/login/", {
		method: "POST",
		headers: JSON_HEADERS,
		body: JSON.stringify({ username, password, ...extra }),
	});
}

async function signedIn(h: Harness, username: string, password = DJANGO_PASSWORD): Promise<CookieJar> {
	const response = await login(h, username, password);
	expect(response.status).toBe(204);
	return new CookieJar().store(response);
}

async function ping(h: Harness, jar: CookieJar) {
	return h.app.request("/api/ping/", { headers: { Cookie: jar.header() } });
}

describe("password sign-in of migrated accounts", () => {
	let h: Harness;
	const ids: Record<string, number> = {};

	beforeAll(async () => {
		h = await createAuthHarness();
		for (const [username, passwordHash] of [
			["sha256", DJANGO_HASHES.pbkdf2_sha256],
			["sha1", DJANGO_HASHES.pbkdf2_sha1],
			["scrypt", DJANGO_HASHES.scrypt],
			["oidc-only", DJANGO_HASHES.unusable],
			// Spike (e): names Django allows that the username plugin's defaults would refuse or fold.
			["Robin", DJANGO_HASHES.scrypt],
			["robin", DJANGO_HASHES.pbkdf2_sha1],
			["Anna Maria", DJANGO_HASHES.scrypt],
			["max.mustermann+yt@example.com", DJANGO_HASHES.scrypt],
			["Jürgen", DJANGO_HASHES.scrypt],
			["x".repeat(150), DJANGO_HASHES.scrypt],
		] as const) {
			ids[username] = await insertAccount(h.database.db, {
				username,
				passwordHash,
				isStaff: false,
				isSuperuser: false,
			});
		}
	});

	for (const username of ["sha256", "sha1", "scrypt"]) {
		it(`signs in with the existing ${username} hash and answers ping for the session`, async () => {
			const response = await login(h, username, DJANGO_PASSWORD);
			expect(response.status).toBe(204);
			expect(await response.text()).toBe("");
			const cookies = response.headers.getSetCookie();
			const session = cookies.find((cookie) => cookie.startsWith("sessionid="));
			expect(session).toMatch(/HttpOnly/i);
			expect(session).toMatch(/SameSite=Lax/i);
			expect(session).not.toMatch(/Secure/i);
			const csrf = cookies.find((cookie) => cookie.startsWith("csrftoken="));
			expect(csrf).toMatch(/^csrftoken=[A-Za-z0-9]{32};/);
			expect(csrf).not.toMatch(/HttpOnly/i);
			const pong = await ping(h, new CookieJar().store(response));
			expect(pong.status).toBe(200);
			expect(await pong.json()).toEqual({
				response: "pong",
				user: ids[username],
				version: "local",
				revision: "unknown",
			});
		});
	}

	it("keeps the stored hash: no reset, no rewrite", async () => {
		await signedIn(h, "sha256");
		const [row] = await h.database.db.query.authAccount.findMany({
			where: (t, { eq }) => eq(t.userId, ids.sha256 ?? 0),
		});
		expect(row?.password).toBe(DJANGO_HASHES.pbkdf2_sha256);
	});

	it("refuses a wrong password and an unusable hash like Django", async () => {
		for (const [username, password] of [
			["sha1", "wrong"],
			["oidc-only", DJANGO_PASSWORD],
			["nobody", DJANGO_PASSWORD],
			["y".repeat(151), DJANGO_PASSWORD],
		] as const) {
			const response = await login(h, username, password);
			expect(response.status).toBe(400);
			expect(await response.json()).toEqual({ error: "Invalid credentials" });
			expect(response.headers.getSetCookie()).toEqual([]);
		}
	});

	it("signs in every Django name as exactly its own account", async () => {
		for (const username of [
			"Robin",
			"robin",
			"Anna Maria",
			"max.mustermann+yt@example.com",
			"Jürgen",
			"x".repeat(150),
		]) {
			const pong = await ping(h, await signedIn(h, username));
			expect(await pong.json()).toMatchObject({ user: ids[username] });
		}
		expect((await login(h, "ROBIN", DJANGO_PASSWORD)).status).toBe(400);
	});

	it("trims both fields like DRF's CharField", async () => {
		expect((await login(h, " scrypt ", ` ${DJANGO_PASSWORD}\n`)).status).toBe(204);
	});

	it("records last_login on sign-in", async () => {
		const before = Date.now();
		await signedIn(h, "Jürgen");
		const [row] = await h.database.db
			.select({ lastLogin: appUser.lastLogin })
			.from(appUser)
			.where(eq(appUser.id, ids.Jürgen ?? 0));
		expect(row?.lastLogin?.getTime()).toBeGreaterThanOrEqual(before - 1000);
	});

	it("keeps a session two days, or a year with remember_me on", async () => {
		const day = 24 * 60 * 60 * 1000;
		const expiry = async (remember?: string) => {
			const response = await login(h, "scrypt", DJANGO_PASSWORD, remember ? { remember_me: remember } : {});
			expect(response.status).toBe(204);
			const [latest] = await h.database.db
				.select({ expiresAt: authSession.expiresAt })
				.from(authSession)
				.where(eq(authSession.userId, ids.scrypt ?? 0))
				.orderBy(desc(authSession.id))
				.limit(1);
			if (!latest) throw new Error("no session stored");
			return (latest.expiresAt.getTime() - Date.now()) / day;
		};
		expect(await expiry()).toBeCloseTo(2, 1);
		expect(await expiry("off")).toBeCloseTo(2, 1);
		expect(await expiry("on")).toBeCloseTo(365, 1);
	});

	it("sends Django's persistent session cookie: two days, or a year with remember_me on", async () => {
		for (const [remember, seconds] of [
			[undefined, 2 * 24 * 60 * 60],
			["off", 2 * 24 * 60 * 60],
			["on", 365 * 24 * 60 * 60],
		] as const) {
			const response = await login(h, "scrypt", DJANGO_PASSWORD, remember ? { remember_me: remember } : {});
			expect(response.status).toBe(204);
			const cookies = response.headers.getSetCookie();
			const session = cookies.find((cookie) => cookie.startsWith("sessionid=")) ?? "";
			expect(session.match(/max-age=\d+/gi)).toEqual([`Max-Age=${seconds}`]);
			const expires = Date.parse(/Expires=([^;]+)/i.exec(session)?.[1] ?? "");
			expect((expires - Date.now()) / 1000).toBeCloseTo(seconds, -2);
			// Better Auth's browser-session marker is never sent.
			expect(cookies.some((cookie) => /dont_remember/.test(cookie))).toBe(false);
		}
	});

	it("counts names in code points and caps no password, like Django", async () => {
		const astral = "𝔘".repeat(150);
		await insertAccount(h.database.db, {
			username: astral,
			passwordHash: DJANGO_HASHES.scrypt,
			isStaff: false,
			isSuperuser: false,
		});
		expect((await login(h, astral, DJANGO_PASSWORD)).status).toBe(204);
		const long = "x".repeat(10_000);
		await changePassword(h.database, "x".repeat(150), long);
		expect((await login(h, "x".repeat(150), long)).status).toBe(204);
		expect((await login(h, "x".repeat(150), `${long}y`)).status).toBe(400);
	});

	it("answers field errors in DRF's shape", async () => {
		const cases: [string, unknown, number, unknown][] = [
			["application/json", {}, 400, { username: ["This field is required."], password: ["This field is required."] }],
			[
				"application/json",
				{ username: " ", password: null },
				400,
				{ username: ["This field may not be blank."], password: ["This field may not be null."] },
			],
			["application/json", { username: true, password: "x" }, 400, { username: ["Not a valid string."] }],
			[
				"application/json",
				{ username: "a", password: "b", remember_me: "yes" },
				400,
				{ remember_me: ['"yes" is not a valid choice.'] },
			],
			["application/json", [], 400, { non_field_errors: ["Invalid data. Expected a dictionary, but got list."] }],
			["text/plain", "username=a", 415, { detail: 'Unsupported media type "text/plain" in request.' }],
		];
		for (const [type, body, status, json] of cases) {
			const response = await h.app.request("/api/user/login/", {
				method: "POST",
				headers: { "Content-Type": type },
				body: typeof body === "string" ? body : JSON.stringify(body),
			});
			expect(response.status).toBe(status);
			expect(await response.json()).toEqual(json);
		}
		const broken = await h.app.request("/api/user/login/", { method: "POST", headers: JSON_HEADERS, body: "{" });
		expect(broken.status).toBe(400);
		expect(await broken.json()).toEqual({ detail: expect.stringMatching(/^JSON parse error - /) });
	});

	it("answers a malformed multipart sign-in with DRF's 400 parse error", async () => {
		const missing = await h.app.request("/api/user/login/", {
			method: "POST",
			headers: { "Content-Type": "multipart/form-data" },
			body: "username=x",
		});
		expect(missing.status).toBe(400);
		expect(await missing.json()).toEqual({
			detail: "Multipart form parse error - Invalid boundary in multipart: None",
		});
		const broken = await h.app.request("/api/user/login/", {
			method: "POST",
			headers: { "Content-Type": "multipart/form-data; boundary=xyz" },
			body: "--xyz\r\nnot a part",
		});
		expect(broken.status).toBe(400);
		expect(((await broken.json()) as { detail: string }).detail).toMatch(/^Multipart form parse error - /);
		const form = new FormData();
		form.set("username", "scrypt");
		form.set("password", DJANGO_PASSWORD);
		expect((await h.app.request("/api/user/login/", { method: "POST", body: form })).status).toBe(204);
	});

	it("accepts a form-encoded sign-in", async () => {
		const response = await h.app.request("/api/user/login/", {
			method: "POST",
			headers: { "Content-Type": "application/x-www-form-urlencoded" },
			body: new URLSearchParams({ username: "scrypt", password: DJANGO_PASSWORD, remember_me: "on" }).toString(),
		});
		expect(response.status).toBe(204);
	});

	it("exposes no Better Auth endpoint, sign-up included", async () => {
		for (const path of ["/api/auth/sign-up/email", "/api/auth/sign-in/username", "/api/auth/get-session"]) {
			const response = await h.app.request(path, {
				method: "POST",
				headers: JSON_HEADERS,
				body: JSON.stringify({ email: "a@example.com", password: "password1234", name: "a", username: "a" }),
			});
			expect(response.status).toBe(404);
		}
	});

	it("reports the sign-in options without OIDC", async () => {
		const response = await h.app.request("/api/user/auth-options/");
		expect(response.status).toBe(200);
		expect(await response.json()).toEqual({ oidc_enabled: false, oidc_login_url: null, local_login_enabled: true });
	});
});

describe("roles", () => {
	let h: Harness;

	beforeAll(async () => {
		h = await createAuthHarness();
		const hash = DJANGO_HASHES.scrypt;
		await insertAccount(h.database.db, { username: "staff", passwordHash: hash, isStaff: true, isSuperuser: false });
		await insertAccount(h.database.db, { username: "viewer", passwordHash: hash, isStaff: false, isSuperuser: false });
		const member = await insertAccount(h.database.db, {
			username: "member",
			passwordHash: hash,
			isStaff: false,
			isSuperuser: false,
		});
		const other = await insertAccount(h.database.db, {
			username: "other",
			passwordHash: hash,
			isStaff: false,
			isSuperuser: false,
		});
		const [admin] = await h.database.db.insert(userGroup).values({ name: "admin" }).returning();
		const [editors] = await h.database.db.insert(userGroup).values({ name: "editors" }).returning();
		await h.database.db.insert(userGroupMember).values([
			{ userId: member, groupId: admin?.id ?? 0 },
			{ userId: other, groupId: editors?.id ?? 0 },
		]);
	});

	it("lets staff and members of the group admin through an admin-only route", async () => {
		for (const username of ["staff", "member"]) {
			const response = await h.app.request("/test/admin-only/", {
				headers: { Cookie: (await signedIn(h, username)).header() },
			});
			expect(response.status).toBe(200);
		}
	});

	it("answers 403 to ordinary accounts and to members of other groups", async () => {
		for (const username of ["viewer", "other"]) {
			const response = await h.app.request("/test/admin-only/", {
				headers: { Cookie: (await signedIn(h, username)).header() },
			});
			expect(response.status).toBe(403);
			expect(await response.json()).toEqual({ detail: "You do not have permission to perform this action." });
		}
	});

	it("answers 403 without credentials, as Django's contract records", async () => {
		const response = await h.app.request("/test/admin-only/");
		expect(response.status).toBe(403);
		expect(await response.json()).toEqual({ detail: "Authentication credentials were not provided." });
	});
});

describe("CSRF on session requests", () => {
	let h: Harness;

	beforeAll(async () => {
		h = await createAuthHarness();
		await insertAccount(h.database.db, {
			username: "viewer",
			passwordHash: DJANGO_HASHES.scrypt,
			isStaff: false,
			isSuperuser: false,
		});
	});

	// The Node adapter's bindings for a request from this peer; uvicorn read X-Forwarded-Proto from rawHeaders.
	function from(remoteAddress: string, headers: Record<string, string>) {
		return { incoming: { rawHeaders: Object.entries(headers).flat(), socket: { remoteAddress } } };
	}

	// HTTPS terminated by a reverse proxy on the loopback address, uvicorn's default trusted proxy.
	async function logout(jar: CookieJar, headers: Record<string, string> = {}) {
		const all = {
			Cookie: jar.header(),
			Host: "yt.example.com",
			Referer: "https://yt.example.com/",
			"X-Forwarded-Proto": "https",
			...headers,
		};
		return h.app.request("/api/user/logout/", { method: "POST", headers: all }, from("127.0.0.1", all));
	}

	function mask(secret: string): string {
		const chars = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";
		const prefix = "a".repeat(16) + "B".repeat(16);
		let cipher = "";
		for (let i = 0; i < 32; i += 1) {
			cipher += chars[(chars.indexOf(secret[i] ?? "") + chars.indexOf(prefix[i] ?? "")) % chars.length];
		}
		return prefix + cipher;
	}

	it("refuses unsafe requests whose token is missing, malformed or wrong, with DRF's messages", async () => {
		const jar = await signedIn(h, "viewer");
		const failures: [Record<string, string>, string][] = [
			[{}, "CSRF token missing."],
			[{ "X-CSRFToken": "short" }, "CSRF token from the 'X-Csrftoken' HTTP header has incorrect length."],
			[{ "X-CSRFToken": "!".repeat(32) }, "CSRF token from the 'X-Csrftoken' HTTP header has invalid characters."],
			[{ "X-CSRFToken": "a".repeat(32) }, "CSRF token from the 'X-Csrftoken' HTTP header incorrect."],
			[
				{ "X-CSRFToken": jar.cookies.get("csrftoken") ?? "", Origin: "https://evil.example.org" },
				"Origin checking failed - https://evil.example.org does not match any trusted origins.",
			],
		];
		for (const [headers, reason] of failures) {
			const response = await logout(jar, headers);
			expect(response.status).toBe(403);
			expect(await response.json()).toEqual({ detail: `CSRF Failed: ${reason}` });
		}
		const noRefererHeaders = {
			Cookie: jar.header(),
			Host: "yt.example.com",
			"X-Forwarded-Proto": "https",
			"X-CSRFToken": jar.cookies.get("csrftoken") ?? "",
		};
		const noReferer = await h.app.request(
			"/api/user/logout/",
			{ method: "POST", headers: noRefererHeaders },
			from("127.0.0.1", noRefererHeaders),
		);
		expect(await noReferer.json()).toEqual({ detail: "CSRF Failed: Referer checking failed - no Referer." });
		const withoutCookie = new CookieJar();
		withoutCookie.cookies.set("sessionid", jar.cookies.get("sessionid") ?? "");
		expect(await (await logout(withoutCookie, { "X-CSRFToken": "a".repeat(32) })).json()).toEqual({
			detail: "CSRF Failed: CSRF cookie not set.",
		});
		// Safe methods pass; the session still works.
		expect((await ping(h, jar)).status).toBe(200);
	});

	it("accepts the cookie value, its masked form and the trusted APP_HOST origin, then ends the session", async () => {
		for (const variant of ["plain", "masked", "origin"] as const) {
			const jar = await signedIn(h, "viewer");
			const secret = jar.cookies.get("csrftoken") ?? "";
			const headers: Record<string, string> = { "X-CSRFToken": variant === "masked" ? mask(secret) : secret };
			if (variant === "origin") headers.Origin = "https://yt.example.com";
			const response = await logout(jar, headers);
			expect(response.status).toBe(204);
			jar.store(response);
			expect(jar.cookies.has("sessionid")).toBe(false);
			expect((await ping(h, jar)).status).toBe(403);
		}
	});

	it("trusts the Host header only when APP_HOST allows it, like ALLOWED_HOSTS", async () => {
		const jar = await signedIn(h, "viewer");
		const token = jar.cookies.get("csrftoken") ?? "";
		// Same-origin by a forged Host: Django's get_host() refuses the host, so it never matches.
		const origin = await logout(jar, {
			Host: "evil.example.org",
			Origin: "https://evil.example.org",
			"X-CSRFToken": token,
		});
		expect(await origin.json()).toEqual({
			detail: "CSRF Failed: Origin checking failed - https://evil.example.org does not match any trusted origins.",
		});
		const referer = await logout(jar, {
			Host: "evil.example.org",
			Referer: "https://evil.example.org/",
			"X-CSRFToken": token,
		});
		expect(await referer.json()).toEqual({
			detail: "CSRF Failed: Referer checking failed - https://evil.example.org/ does not match any trusted origins.",
		});
		// An allowed host with its port still counts as the request's own origin.
		const allowed = await logout(jar, {
			Host: "yt.example.com:443",
			Origin: "https://yt.example.com:443",
			"X-CSRFToken": token,
		});
		expect(allowed.status).toBe(204);
	});

	it("takes HTTPS from X-Forwarded-Proto only behind a trusted proxy, like uvicorn", async () => {
		const jar = await signedIn(h, "viewer");
		const headers = {
			Cookie: jar.header(),
			Host: "yt.example.com",
			"X-Forwarded-Proto": "https",
			"X-CSRFToken": jar.cookies.get("csrftoken") ?? "",
		};
		const request = (peer: string, url = "/api/user/logout/") =>
			h.app.request(url, { method: "POST", headers }, from(peer, headers));
		// Behind the loopback proxy the request is HTTPS, so a missing Referer fails.
		expect(await (await request("127.0.0.1")).json()).toEqual({
			detail: "CSRF Failed: Referer checking failed - no Referer.",
		});
		// Another peer's header is ignored, as is an absolute https request target: the socket is plain HTTP.
		expect((await request("203.0.113.9", "https://yt.example.com/api/user/logout/")).status).toBe(204);
	});

	it("prefers a non-empty csrfmiddlewaretoken form field to the header, like Django", async () => {
		for (const [field, header, status, detail] of [
			["a".repeat(32), "good", 403, "CSRF Failed: CSRF token from POST incorrect."],
			["short", "good", 403, "CSRF Failed: CSRF token from POST has incorrect length."],
			["good", undefined, 204, null],
			["", "good", 204, null],
		] as const) {
			const jar = await signedIn(h, "viewer");
			const token = jar.cookies.get("csrftoken") ?? "";
			const extra: Record<string, string> = { "Content-Type": "application/x-www-form-urlencoded" };
			if (header) extra["X-CSRFToken"] = token;
			const all = { Cookie: jar.header(), Host: "yt.example.com", Referer: "https://yt.example.com/", ...extra };
			const response = await h.app.request("/api/user/logout/", {
				method: "POST",
				headers: all,
				body: new URLSearchParams({ csrfmiddlewaretoken: field === "good" ? token : field }).toString(),
			});
			expect(response.status).toBe(status);
			if (detail) expect(await response.json()).toEqual({ detail });
		}
		// The same precedence for multipart bodies.
		const jar = await signedIn(h, "viewer");
		const form = new FormData();
		form.set("csrfmiddlewaretoken", "a".repeat(32));
		const multipart = await h.app.request("/api/user/logout/", {
			method: "POST",
			headers: { Cookie: jar.header(), "X-CSRFToken": jar.cookies.get("csrftoken") ?? "" },
			body: form,
		});
		expect(await multipart.json()).toEqual({ detail: "CSRF Failed: CSRF token from POST incorrect." });
	});

	it("ends the previous session on sign-in, for the same account and for another", async () => {
		await insertAccount(h.database.db, {
			username: "other",
			passwordHash: DJANGO_HASHES.scrypt,
			isStaff: false,
			isSuperuser: false,
		});
		for (const next of ["viewer", "other"]) {
			const jar = await signedIn(h, "viewer");
			const response = await h.app.request("/api/user/login/", {
				method: "POST",
				headers: { ...JSON_HEADERS, Cookie: jar.header(), "X-CSRFToken": jar.cookies.get("csrftoken") ?? "" },
				body: JSON.stringify({ username: next, password: DJANGO_PASSWORD }),
			});
			expect(response.status).toBe(204);
			expect((await ping(h, jar)).status).toBe(403);
			const pong = await ping(h, new CookieJar().store(response));
			expect(((await pong.json()) as { user: number }).user).toBeTypeOf("number");
		}
	});

	it("checks CSRF on a sign-in that already has a session, as DRF does", async () => {
		const jar = await signedIn(h, "viewer");
		const response = await h.app.request("/api/user/login/", {
			method: "POST",
			headers: { ...JSON_HEADERS, Cookie: jar.header() },
			body: JSON.stringify({ username: "viewer", password: DJANGO_PASSWORD }),
		});
		expect(response.status).toBe(403);
		expect(await response.json()).toEqual({ detail: "CSRF Failed: CSRF token missing." });
	});

	it("needs no CSRF token for token requests and refuses anonymous logout", async () => {
		const anonymous = await h.app.request("/api/user/logout/", { method: "POST" });
		expect(anonymous.status).toBe(403);
		expect(await anonymous.json()).toEqual({ detail: "Authentication credentials were not provided." });
		const token = await h.app.request("/api/user/logout/", { method: "POST", headers: { Authorization: "Token abc" } });
		expect(await token.json()).toEqual({ detail: "Invalid token." });
	});
});

describe("with OIDC configured", () => {
	it("disables password sign-in without APP_USERNAME and reports OIDC like Django", async () => {
		const h = await createAuthHarness({
			APP_OIDC_ISSUER: "https://idp.example.com/application/o/yt/",
			APP_USERNAME: null,
		});
		const response = await login(h, "anyone", "x");
		expect(response.status).toBe(403);
		expect(await response.json()).toEqual({ error: "Password login disabled" });
		const options = await h.app.request("/api/user/auth-options/");
		expect(await options.json()).toEqual({
			oidc_enabled: true,
			oidc_login_url: "/api/user/oidc/login/",
			local_login_enabled: false,
		});
	});
});

describe("Firefox writes", () => {
	it("requires an exact origin, operation, live session and single-use grant", async () => {
		const h = await createAuthHarness();
		const id = await insertAccount(h.database.db, {
			username: "reader",
			passwordHash: DJANGO_HASHES.scrypt,
			isStaff: false,
			isSuperuser: false,
		});
		const jar = await signedIn(h, "reader");
		const other = await signedIn(h, "reader");
		const origin = "moz-extension://11111111-2222-4333-a444-555555555555";
		const logout = "/api/user/logout/";
		const headers = {
			origin,
			Cookie: jar.header(),
			"X-YTA-Account": String(id),
			"X-YTA-Operation": "POST /api/user/logout/",
		};
		const issue = (extra: Record<string, string> = {}) =>
			h.app.request("/api/user/firefox-proof/", { method: "POST", headers: { ...headers, ...extra } });
		const mint = async (operation = headers["X-YTA-Operation"]) => {
			const response = await issue({ "X-YTA-Operation": operation });
			expect(response.status).toBe(200);
			expect(response.headers.get("cache-control")).toContain("no-store");
			const { proof } = (await response.json()) as { proof: string };
			expect(proof).toMatch(/^[a-f0-9]{64}$/);
			return proof;
		};
		const write = (proof: string, extra: Record<string, string> = {}) =>
			h.app.request(logout, {
				method: "POST",
				headers: { origin, Cookie: jar.header(), "X-YTA-Proof": proof, ...extra },
			});
		const denied: Record<string, string>[] = [
			{ origin: "https://example.com" },
			{ origin: "null" },
			{ origin: `${origin}.example.com` },
			{ Cookie: "" },
			{ "X-YTA-Account": String(id + 1) },
			{ "X-YTA-Operation": "POST /api/download/" },
			{ "X-YTA-Operation": "DELETE /api/appsettings/token/" },
		];
		for (const extra of denied) {
			expect((await issue(extra)).status).toBe(403);
		}
		expect((await h.app.request(logout, { method: "POST", headers })).status).toBe(403);
		const expired = await mint();
		await h.database.db
			.update(runtimeValue)
			.set({ expiresAt: new Date(0) })
			.where(like(runtimeValue.key, "firefox-write:%"));
		expect((await write(expired)).status).toBe(403);
		expect((await write(await mint("POST /api/channel/request/"))).status).toBe(403);
		const valid = await mint();
		expect((await write(valid, { Cookie: other.header() })).status).toBe(403);
		expect((await write(valid, { origin: origin.replace("1111", "abcd") })).status).toBe(403);
		expect((await write(valid, { origin: "https://example.com" })).status).toBe(403);
		const unused = await mint();
		const results = await Promise.all([write(valid), write(valid)]);
		expect(results.map((r) => r.status).sort()).toEqual([204, 403]);
		expect((await write(unused)).status).toBe(403);
		expect((await issue()).status).toBe(403);
	});
});
