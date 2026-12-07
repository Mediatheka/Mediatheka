import { createHash } from "node:crypto";
import { eq } from "drizzle-orm";
import type { JWTPayload } from "jose";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { oidcProviderId } from "../../shared/db/django.ts";
import {
	appUser,
	authAccount,
	authSession,
	authVerification,
	channel,
	channelFollow,
} from "../../shared/db/schema/index.ts";
import { insertAccount } from "./accounts.ts";
import { CLIENT_ID, createFakeIssuer, ISSUER, OIDC_SETTINGS, ORIGIN, REDIRECT_URI } from "./fake-issuer.ts";
import { safeNext } from "./oidc.ts";
import { CookieJar, createAuthHarness, DJANGO_HASHES, DJANGO_PASSWORD } from "./testing.ts";

type Harness = Awaited<ReturnType<typeof createAuthHarness>>;
type Fake = Awaited<ReturnType<typeof createFakeIssuer>>["issuer"];

const FAILED = "/login/?oidc_error=1";

async function setup(settings: Record<string, unknown> = {}) {
	const { issuer, transport } = await createFakeIssuer();
	const h = await createAuthHarness({ ...OIDC_SETTINGS, ...settings }, transport);
	return { h, fake: issuer };
}

async function get(h: Harness, path: string, jar: CookieJar): Promise<Response> {
	const response = await h.app.request(path, { headers: { Cookie: jar.header() } });
	jar.store(response);
	return response;
}

/** The browser's round trip: our login route, the provider, our callback. */
async function signIn(h: Harness, fake: Fake, claims: JWTPayload, jar = new CookieJar(), query = "") {
	const start = await get(h, `/api/user/oidc/login/${query}`, jar);
	expect(start.status).toBe(302);
	const location = start.headers.get("Location") ?? "";
	const callback = await get(h, fake.authorize(location, claims), jar);
	return { jar, start, location, callback };
}

async function pingUser(h: Harness, jar: CookieJar): Promise<number | null> {
	const response = await h.app.request("/api/ping/", { headers: { Cookie: jar.header() } });
	return response.status === 200 ? ((await response.json()) as { user: number }).user : null;
}

describe("OIDC sign-in", () => {
	// One database for the block: each test signs in with its own subjects.
	let h: Harness;
	let fake: Fake;
	beforeAll(async () => {
		({ h, fake } = await setup());
	});
	beforeEach(() => fake.reset());

	async function userOf(sub: string) {
		const [row] = await h.database.db
			.select({ user: appUser })
			.from(authAccount)
			.innerJoin(appUser, eq(appUser.id, authAccount.userId))
			.where(eq(authAccount.accountId, sub));
		return row?.user;
	}

	it("sends S256 PKCE, a nonce, the registered redirect URI and Django's scopes to the discovered endpoint", async () => {
		const start = await get(h, "/api/user/oidc/login/", new CookieJar());
		const url = new URL(start.headers.get("Location") ?? "");
		expect(`${url.origin}${url.pathname}`).toBe(`${ORIGIN}/application/o/authorize/`);
		expect(Object.fromEntries(url.searchParams)).toMatchObject({
			response_type: "code",
			client_id: CLIENT_ID,
			redirect_uri: REDIRECT_URI,
			scope: "openid profile email",
			code_challenge_method: "S256",
		});
		expect(url.searchParams.get("nonce")).toMatch(/^.{32}$/);
		expect(url.searchParams.get("code_challenge")).toMatch(/^[A-Za-z0-9_-]{43}$/);
		expect(url.searchParams.has("prompt")).toBe(false);
		// Django's discovery URL: issuer.rstrip("/") plus the well-known path.
		expect(fake.requests[0]?.url).toBe(`${ORIGIN}/application/o/yt/.well-known/openid-configuration`);
	});

	it("signs an existing migrated identity in as the same account, follows included", async () => {
		const userId = await insertAccount(h.database.db, {
			username: "oidc-migrated",
			passwordHash: DJANGO_HASHES.unusable,
			isStaff: false,
			isSuperuser: false,
		});
		// What the conversion writes for Django's FederatedIdentity(issuer, subject).
		await h.database.db
			.insert(authAccount)
			.values({ userId, providerId: oidcProviderId(ISSUER), accountId: "subject-1" });
		await h.database.db.insert(channel).values({
			id: "UC123",
			name: "Channel",
			active: true,
			subscribed: false,
			lastRefresh: 0,
			overrides: {},
			metadata: {},
			subscriptionSchedule: {},
			checkGeneration: 0,
			checkPolicy: "default",
		});
		await h.database.db.insert(channelFollow).values({ userId, channelId: "UC123", createdAt: new Date() });
		const { jar, callback } = await signIn(h, fake, { sub: "subject-1" }, new CookieJar(), "?next=/channel/UC123/");
		expect(callback.status).toBe(302);
		expect(callback.headers.get("Location")).toBe("/channel/UC123/");
		expect(callback.headers.get("Referrer-Policy")).toBe("no-referrer");
		expect(await pingUser(h, jar)).toBe(userId);
		expect(await h.database.db.select().from(authAccount).where(eq(authAccount.accountId, "subject-1"))).toHaveLength(
			1,
		);
		expect(await h.database.db.select().from(channelFollow).where(eq(channelFollow.userId, userId))).toHaveLength(1);
	});

	it("creates an account on first login with Django's random name, no password and no stored provider tokens", async () => {
		const { jar } = await signIn(h, fake, { sub: "new-subject", email: "someone@example.com", name: "Someone" });
		const userId = await pingUser(h, jar);
		const user = await userOf("new-subject");
		expect(user?.id).toBe(userId);
		expect(user?.username).toMatch(/^oidc-[0-9a-f]{48}$/);
		expect(user?.email).toBe(`user-${userId}@accounts.invalid`);
		expect(user).toMatchObject({ isStaff: false, isSuperuser: false });
		const accounts = await h.database.db
			.select()
			.from(authAccount)
			.where(eq(authAccount.userId, Number(userId)));
		expect(accounts).toEqual([
			expect.objectContaining({
				providerId: oidcProviderId(ISSUER),
				accountId: "new-subject",
				accessToken: null,
				refreshToken: null,
				idToken: null,
				password: null,
			}),
		]);
		// The same subject signs in again as the same account; the tokens stay unstored.
		const again = await signIn(h, fake, { sub: "new-subject" });
		expect(await pingUser(h, again.jar)).toBe(userId);
		expect(
			await h.database.db
				.select({ idToken: authAccount.idToken, accessToken: authAccount.accessToken })
				.from(authAccount)
				.where(eq(authAccount.userId, Number(userId))),
		).toEqual([{ idToken: null, accessToken: null }]);
	});

	it("grants and removes admin from APP_OIDC_ADMIN_GROUP on each login", async () => {
		const admin = async (claims: JWTPayload) => {
			const { jar } = await signIn(h, fake, { sub: "admin-subject", ...claims });
			const userId = await pingUser(h, jar);
			const [user] = await h.database.db
				.select()
				.from(appUser)
				.where(eq(appUser.id, Number(userId)));
			const token = await h.app.request("/test/admin-only/", { headers: { Cookie: jar.header() } });
			return { isStaff: user?.isStaff, isSuperuser: user?.isSuperuser, adminRoute: token.status };
		};
		expect(await admin({ groups: ["other", "yt-admins"] })).toEqual({
			isStaff: true,
			isSuperuser: false,
			adminRoute: 200,
		});
		expect(await admin({ groups: ["other"] })).toEqual({ isStaff: false, isSuperuser: false, adminRoute: 403 });
		expect(await admin({ groups: ["yt-admins"] })).toMatchObject({ isStaff: true });
		// A malformed claim is no membership.
		expect(await admin({ groups: "yt-admins" })).toMatchObject({ isStaff: false });
		expect(await admin({ groups: ["yt-admins", 1] })).toMatchObject({ isStaff: false });
	});

	for (const [name, tamper] of [
		["a forged signature", { foreignKey: true }],
		["another nonce", { nonce: "replayed-nonce" }],
		["another audience", { claims: { aud: "other-client" } }],
		["another issuer", { claims: { iss: `${ORIGIN}/application/o/other/` } }],
		["an expired token", { claims: { exp: Math.floor(Date.now() / 1000) - 1 } }],
		["an over-long subject", { claims: { sub: "s".repeat(256) } }],
		["an issuance in the future", { claims: { iat: Math.floor(Date.now() / 1000) + 60 } }],
		["another authorized party", { claims: { azp: "other-client" } }],
		["several audiences without an authorized party", { claims: { aud: [CLIENT_ID, "other-client"] as string[] } }],
		["a wrong access token hash", { claims: { at_hash: "AAAAAAAAAAAAAAAAAAAAAA" } }],
	] as const) {
		it(`refuses ${name} without a session`, async () => {
			fake.tamper = tamper;
			const sessions = (await h.database.db.select().from(authSession)).length;
			const { jar, callback } = await signIn(h, fake, { sub: "tampered" });
			expect(callback.headers.get("Location")).toBe(FAILED);
			expect(await pingUser(h, jar)).toBeNull();
			expect(await h.database.db.select().from(authSession)).toHaveLength(sessions);
			expect(await userOf("tampered")).toBeUndefined();
		});
	}

	it("accepts a matching access token hash and several audiences with this client as authorized party", async () => {
		// The double issues "provider-access-token"; its at_hash is the left half of its SHA-256.
		const digest = createHash("sha256").update("provider-access-token").digest();
		fake.tamper = {
			claims: { at_hash: digest.subarray(0, 16).toString("base64url"), aud: [CLIENT_ID, "other"], azp: CLIENT_ID },
		};
		const { jar, callback } = await signIn(h, fake, { sub: "hash-subject" });
		expect(callback.headers.get("Location")).toBe("/");
		expect(await pingUser(h, jar)).not.toBeNull();
	});

	it("lets exactly one of two concurrent callbacks reach the code exchange", async () => {
		const jar = new CookieJar();
		const start = await get(h, "/api/user/oidc/login/", jar);
		const callback = fake.authorize(start.headers.get("Location") ?? "", { sub: "concurrent-callback" });
		const headers = { Cookie: jar.header() };
		const answers = await Promise.all([h.app.request(callback, { headers }), h.app.request(callback, { headers })]);
		expect(answers.map((answer) => answer.headers.get("Location")).sort()).toEqual(["/", FAILED]);
		expect(fake.requests.filter((request) => request.url.endsWith("/application/o/token/"))).toHaveLength(1);
	});

	it("drops a sign-in that the browser superseded or that outlived five minutes", async () => {
		const jar = new CookieJar();
		const first = await get(h, "/api/user/oidc/login/", jar);
		const firstCookies = new CookieJar();
		for (const [name, value] of jar.cookies) firstCookies.cookies.set(name, value);
		await get(h, "/api/user/oidc/login/", jar);
		const superseded = fake.authorize(first.headers.get("Location") ?? "", { sub: "superseded" });
		expect((await get(h, superseded, firstCookies)).headers.get("Location")).toBe(FAILED);

		const late = new CookieJar();
		const start = await get(h, "/api/user/oidc/login/", late);
		const state = new URL(start.headers.get("Location") ?? "").searchParams.get("state");
		await h.database.db
			.update(authVerification)
			.set({ createdAt: new Date(Date.now() - 301_000) })
			.where(eq(authVerification.identifier, `auth-state:${state}`));
		const callback = await get(h, fake.authorize(start.headers.get("Location") ?? "", { sub: "late" }), late);
		expect(callback.headers.get("Location")).toBe(FAILED);
		expect(await userOf("late")).toBeUndefined();
	});

	it("logs no callback data when Better Auth refuses a state or an issuer", async () => {
		const lines: string[] = [];
		const spies = (["log", "info", "warn", "error", "debug"] as const).map((method) =>
			vi.spyOn(console, method).mockImplementation((...args: unknown[]) => {
				lines.push(
					args.map((arg) => (arg instanceof Error ? `${arg.stack} ${JSON.stringify(arg)}` : String(arg))).join(" "),
				);
			}),
		);
		try {
			// Better Auth's own state cookie is gone, so its state check fails after our fence let the request in.
			const jar = new CookieJar();
			const start = await get(h, "/api/user/oidc/login/", jar);
			const state = new URL(start.headers.get("Location") ?? "").searchParams.get("state") ?? "";
			for (const name of [...jar.cookies.keys()]) if (name.endsWith(".state")) jar.cookies.delete(name);
			const mismatch = await get(h, fake.authorize(start.headers.get("Location") ?? "", { sub: "logged" }), jar);
			expect(mismatch.headers.get("Location")).toBe(FAILED);
			// RFC 9207's iss parameter naming another issuer.
			const other = new CookieJar();
			const second = await get(h, "/api/user/oidc/login/", other);
			const evil = "https://evil.example/issuer-in-the-log";
			const callback = `${fake.authorize(second.headers.get("Location") ?? "", { sub: "logged" })}&iss=${encodeURIComponent(evil)}`;
			expect((await get(h, callback, other)).headers.get("Location")).toBe(FAILED);
			expect(lines.length).toBeGreaterThan(0);
			expect(lines.join("\n")).not.toContain(state);
			expect(lines.join("\n")).not.toContain(evil);
			expect(new Set(lines)).toEqual(new Set(["OIDC sign-in refused", "OIDC authentication failed"]));
		} finally {
			for (const spy of spies) spy.mockRestore();
		}
	});

	it("signs in a migrated subject of 255 characters that UTF-16 counts twice, as Django counted it", async () => {
		const subject = "𝔘".repeat(255);
		const userId = await insertAccount(h.database.db, {
			username: "oidc-astral",
			passwordHash: null,
			isStaff: false,
			isSuperuser: false,
		});
		await h.database.db.insert(authAccount).values({ userId, providerId: oidcProviderId(ISSUER), accountId: subject });
		const { jar } = await signIn(h, fake, { sub: subject });
		expect(await pingUser(h, jar)).toBe(userId);
	});

	it("refuses a replayed callback, a foreign browser and duplicated parameters", async () => {
		const jar = new CookieJar();
		const start = await get(h, "/api/user/oidc/login/", jar);
		const callback = fake.authorize(start.headers.get("Location") ?? "", { sub: "s" });
		// Another browser without the state cookie.
		expect((await get(h, callback, new CookieJar())).headers.get("Location")).toBe(FAILED);
		expect((await get(h, `${callback}&state=x`, jar)).headers.get("Location")).toBe(FAILED);
		expect(
			(await get(h, callback.replace(/state=[^&]+/, `state=${"x".repeat(257)}`), jar)).headers.get("Location"),
		).toBe(FAILED);
		const first = await get(h, callback, jar);
		expect(first.headers.get("Location")).toBe("/");
		const signedIn = await pingUser(h, jar);
		const replay = await get(h, callback, new CookieJar().store(first));
		expect(replay.headers.get("Location")).toBe(FAILED);
		expect(signedIn).not.toBeNull();
	});

	it("keeps next to local paths like safe_next", async () => {
		expect(safeNext("/channel/?a=1")).toBe("/channel/?a=1");
		for (const unsafe of [
			"//evil.example",
			"/%2F/evil.example",
			"/\\evil",
			"https://evil.example/",
			"/a%0Ab",
			"/a b",
			"",
		]) {
			expect(safeNext(unsafe)).toBe("/");
		}
		const { callback } = await signIn(
			h,
			fake,
			{ sub: "s" },
			new CookieJar(),
			`?next=${encodeURIComponent("//evil.example")}`,
		);
		expect(callback.headers.get("Location")).toBe("/");
	});

	it("forwards prompt=none and answers a provider without a session with oidc_silent", async () => {
		const jar = new CookieJar();
		const start = await get(h, `/api/user/oidc/login/?prompt=none&next=${encodeURIComponent("/videos/")}`, jar);
		const location = start.headers.get("Location") ?? "";
		expect(new URL(location).searchParams.get("prompt")).toBe("none");
		const silent = await get(h, fake.refuse(location, "login_required"), jar);
		expect(silent.headers.get("Location")).toBe("/login/?oidc_silent=1");
		// The same answer to an interactive sign-in is a failure, and so is any other error.
		const interactive = new CookieJar();
		const plain = await get(h, "/api/user/oidc/login/", interactive);
		expect(
			(await get(h, fake.refuse(plain.headers.get("Location") ?? "", "login_required"), interactive)).headers.get(
				"Location",
			),
		).toBe(FAILED);
		const other = new CookieJar();
		const quiet = await get(h, "/api/user/oidc/login/?prompt=none", other);
		const denied = await get(h, fake.refuse(quiet.headers.get("Location") ?? "", "access_denied"), other);
		expect(denied.headers.get("Location")).toBe(FAILED);
	});
});

describe("OIDC provider checks", () => {
	let shared: Awaited<ReturnType<typeof setup>>;
	beforeAll(async () => {
		shared = await setup();
	});
	beforeEach(() => shared.fake.reset());

	async function startFails(change: (fake: Fake) => void, settings?: Record<string, unknown>) {
		const { h, fake } = settings ? await setup(settings) : shared;
		change(fake);
		const response = await get(h, "/api/user/oidc/login/", new CookieJar());
		return { response, location: response.headers.get("Location"), fake };
	}

	for (const [name, change] of [
		["a discovery issuer that differs in its trailing slash", (f: Fake) => (f.metadata.issuer = ISSUER.slice(0, -1))],
		[
			"a plain HTTP endpoint",
			(f: Fake) => (f.metadata.token_endpoint = "http://idp.example.test/application/o/token/"),
		],
		[
			"an endpoint on another origin",
			(f: Fake) => (f.metadata.authorization_endpoint = "https://evil.example/authorize/"),
		],
		["a JWKS on another port", (f: Fake) => (f.metadata.jwks_uri = "https://idp.example.test:8443/jwks/")],
		["metadata without RS256", (f: Fake) => (f.metadata.id_token_signing_alg_values_supported = ["HS256"])],
		[
			"a redirected discovery",
			(f: Fake) =>
				f.override.set("/application/o/yt/.well-known/openid-configuration", () =>
					Response.redirect("https://idp.example.test/elsewhere", 302),
				),
		],
		[
			"a provider that does not answer in time",
			(f: Fake) => f.override.set("/application/o/yt/.well-known/openid-configuration", () => "hang"),
		],
	] as const) {
		it(`fails the sign-in on ${name}`, async () => {
			const { location } = await startFails(change);
			expect(location).toBe(FAILED);
		});
	}

	it("refuses a redirect of the token endpoint", async () => {
		const { h, fake } = shared;
		fake.override.set("/application/o/token/", () => Response.redirect("https://idp.example.test/elsewhere", 307));
		const { callback, jar } = await signIn(h, fake, { sub: "s" });
		expect(callback.headers.get("Location")).toBe(FAILED);
		expect(await pingUser(h, jar)).toBeNull();
	});

	it("builds the discovery URL of an issuer without a trailing slash like Django", async () => {
		const issuer = ISSUER.slice(0, -1);
		const { fake, response } = await startFails((f) => (f.metadata.issuer = issuer), { APP_OIDC_ISSUER: issuer });
		expect(response.headers.get("Location")).toMatch(/^https:\/\/idp\.example\.test\/application\/o\/authorize\//);
		expect(fake.requests[0]?.url).toBe(`${ORIGIN}/application/o/yt/.well-known/openid-configuration`);
	});

	for (const [name, settings] of [
		["without a client secret", { APP_OIDC_CLIENT_SECRET: "" }],
		["without a client ID", { APP_OIDC_CLIENT_ID: "" }],
		["with a plain HTTP issuer", { APP_OIDC_ISSUER: "http://idp.example.test/application/o/yt/" }],
		["with another callback path", { APP_OIDC_REDIRECT_URI: "https://yt.example.com/api/auth/callback/" }],
		["with a plain HTTP callback", { APP_OIDC_REDIRECT_URI: "http://yt.example.com/api/user/oidc/callback/" }],
	] as const) {
		it(`cannot authenticate ${name}`, async () => {
			const { location, fake } = await startFails(() => {}, settings);
			expect(location).toBe(FAILED);
			expect(fake.requests).toHaveLength(0);
		});
	}
});

describe("OIDC without an admin group", () => {
	it("grants nobody admin", async () => {
		const { h, fake } = await setup({ APP_OIDC_ADMIN_GROUP: "" });
		const { jar } = await signIn(h, fake, { sub: "s", groups: [""] });
		const [user] = await h.database.db
			.select()
			.from(appUser)
			.where(eq(appUser.id, Number(await pingUser(h, jar))));
		expect(user?.isStaff).toBe(false);
	});
});

describe("OIDC routes without an issuer", () => {
	it("answer 404 like Django", async () => {
		const h = await createAuthHarness();
		for (const path of ["/api/user/oidc/login/", "/api/user/oidc/callback/?state=x&code=y"]) {
			const response = await h.app.request(path);
			expect(response.status).toBe(404);
			expect(await response.json()).toEqual({ error: "OIDC unavailable" });
		}
	});
});

describe("password sign-in with OIDC", () => {
	async function login(h: Harness, username: string, password: string) {
		return h.app.request("/api/user/login/", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ username, password }),
		});
	}

	it("lets only the APP_USERNAME administrator sign in with its password, refusing everyone else with 403", async () => {
		const { h } = await setup();
		await insertAccount(h.database.db, {
			username: "admin",
			passwordHash: DJANGO_HASHES.scrypt,
			isStaff: true,
			isSuperuser: true,
		});
		await insertAccount(h.database.db, {
			username: "local",
			passwordHash: DJANGO_HASHES.scrypt,
			isStaff: false,
			isSuperuser: false,
		});
		expect((await login(h, "admin", DJANGO_PASSWORD)).status).toBe(204);
		for (const [username, password] of [
			["local", DJANGO_PASSWORD],
			["admin", "wrong"],
			["nobody", "wrong"],
		]) {
			const response = await login(h, username ?? "", password ?? "");
			expect(response.status).toBe(403);
			expect(await response.json()).toEqual({ error: "Password login disabled" });
		}
		const malformed = await h.app.request("/api/user/login/", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: "{}",
		});
		expect(malformed.status).toBe(403);
		const options = await h.app.request("/api/user/auth-options/");
		expect(await options.json()).toEqual({
			oidc_enabled: true,
			oidc_login_url: "/api/user/oidc/login/",
			local_login_enabled: true,
		});
	});

	it("refuses a regular account named APP_USERNAME and an administrator once demoted", async () => {
		const { h } = await setup();
		// A migrated database: the real administrator has another name, an ordinary account holds APP_USERNAME.
		await insertAccount(h.database.db, {
			username: "root",
			passwordHash: DJANGO_HASHES.scrypt,
			isStaff: true,
			isSuperuser: true,
		});
		const named = await insertAccount(h.database.db, {
			username: "admin",
			passwordHash: DJANGO_HASHES.scrypt,
			isStaff: false,
			isSuperuser: false,
		});
		expect((await login(h, "admin", DJANGO_PASSWORD)).status).toBe(403);
		expect((await login(h, "root", DJANGO_PASSWORD)).status).toBe(403);
		await h.database.db.update(appUser).set({ isStaff: true }).where(eq(appUser.id, named));
		expect((await login(h, "admin", DJANGO_PASSWORD)).status).toBe(204);
		await h.database.db.update(appUser).set({ isStaff: false }).where(eq(appUser.id, named));
		expect((await login(h, "admin", DJANGO_PASSWORD)).status).toBe(403);
	});

	it("refuses every password and reports no local login without APP_USERNAME, as Django did", async () => {
		const { h } = await setup({ APP_USERNAME: null });
		await insertAccount(h.database.db, {
			username: "admin",
			passwordHash: DJANGO_HASHES.scrypt,
			isStaff: true,
			isSuperuser: true,
		});
		const response = await login(h, "admin", DJANGO_PASSWORD);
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

describe("logout with OIDC", () => {
	it("hands a federated account the provider's end-session URL and a local one 204", async () => {
		const { h, fake } = await setup();
		const { jar } = await signIn(h, fake, { sub: "s" });
		const csrf = jar.cookies.get("csrftoken") ?? "";
		const logout = await h.app.request("/api/user/logout/", {
			method: "POST",
			headers: {
				Cookie: jar.header(),
				"X-CSRFToken": csrf,
				Referer: "https://yt.example.com/",
				Origin: "https://yt.example.com",
			},
		});
		expect(logout.status).toBe(200);
		expect(await logout.json()).toEqual({
			logout_url:
				"https://idp.example.test/application/o/yt/end-session/?client_id=example-client&post_logout_redirect_uri=https%3A%2F%2Fyt.example.com%2Flogin%2F%3Flogged_out%3D1",
		});
		expect(await pingUser(h, jar.store(logout))).toBeNull();

		await insertAccount(h.database.db, {
			username: "admin",
			passwordHash: DJANGO_HASHES.scrypt,
			isStaff: true,
			isSuperuser: true,
		});
		const local = new CookieJar().store(await login(h, "admin"));
		const localLogout = await h.app.request("/api/user/logout/", {
			method: "POST",
			headers: {
				Cookie: local.header(),
				"X-CSRFToken": local.cookies.get("csrftoken") ?? "",
				Origin: "https://yt.example.com",
			},
		});
		expect(localLogout.status).toBe(204);
	});

	it("answers 204 when the end-session endpoint is on another origin", async () => {
		const { h, fake } = await setup();
		const { jar } = await signIn(h, fake, { sub: "s" });
		fake.metadata.end_session_endpoint = "https://evil.example/end-session/";
		const logout = await h.app.request("/api/user/logout/", {
			method: "POST",
			headers: {
				Cookie: jar.header(),
				"X-CSRFToken": jar.cookies.get("csrftoken") ?? "",
				Origin: "https://yt.example.com",
			},
		});
		expect(logout.status).toBe(204);
	});

	async function login(h: Harness, username: string) {
		return h.app.request("/api/user/login/", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ username, password: DJANGO_PASSWORD }),
		});
	}
});
