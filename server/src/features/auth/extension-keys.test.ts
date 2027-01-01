import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../../app.ts";
import { connectPostgres, type Database } from "../../shared/db/client.ts";
import { createMigratedPgliteDatabase } from "../../shared/db/pglite.ts";
import { apiToken, appUser, extensionKey, userGroup, userGroupMember } from "../../shared/db/schema/index.ts";
import { migrateAtStartup } from "../../shared/db/startup.ts";
import { holdTestDatabase, postgresSettingsFromUrl, resetDatabase } from "../../shared/db/testing.ts";
import { createStorage } from "../../shared/storage/index.ts";
import { createSettingsService } from "../settings/index.ts";
import { createTaskService } from "../tasks/index.ts";
import { createUsersService } from "../users/index.ts";
import { changePassword, insertAccount } from "./accounts.ts";
import { createFakeIssuer, OIDC_SETTINGS } from "./fake-issuer.ts";
import { createAuthService } from "./service.ts";
import { CookieJar, DJANGO_HASHES, DJANGO_PASSWORD, SETTINGS } from "./testing.ts";

const PATH = "/api/user/extension-key/";
const CURRENT = `${PATH}current/`;
const INVALID = { detail: "Invalid extension key." };
const NOT_ALLOWED = { detail: "This key cannot be used here." };
const MISSING = { detail: "Authentication credentials were not provided." };
const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const TOKEN = "9944b09199c62bcf9418ad846dd0e4bbdfc6ee4b";
const CHANNEL = `UC${"a".repeat(22)}`;
const VIDEO = "abcdefghijk";
const PLAYLIST = `PL${"b".repeat(32)}`;

const postgresUrl = process.env.SERVER_TEST_POSTGRES_URL;
if (process.env.CI && !postgresUrl) throw new Error("SERVER_TEST_POSTGRES_URL must be set in CI");

type Created = { id: number; key: string; name: string; created: string };
type Listed = { data: { id: number; name: string; created: string; last_used: string | null }[] };

let folder: string;
beforeAll(async () => {
	folder = await mkdtemp(join(tmpdir(), "extension-keys-"));
});
afterAll(() => rm(folder, { recursive: true, force: true }));

/** The whole application on real services; only yt-dlp, the queue and backup files are doubles. */
function openApp(database: Database, auth = createAuthService(database, SETTINGS)) {
	const enqueue = async () => "00000000-0000-4000-8000-000000000000";
	const storage = createStorage({ mediaDir: folder, cacheDir: folder });
	const cookies = {
		status: async () => ({ cookie_enabled: false }),
		check: async () => ({ cookie_enabled: false }),
		put: async () => ({ cookie_enabled: true }),
		revoke: async () => {},
	};
	const app = createApp({
		build: { version: "local", revision: "unknown" },
		start: "s1",
		auth,
		settings: createSettingsService(database),
		cookies: cookies as never,
		origins: { stored: () => [] } as never,
		channels: { database, mediaDir: folder },
		subscriptions: { database, enqueue, timeZone: "UTC" },
		stats: { database },
		playlists: { database, storage, queue: { enqueue } },
		downloads: { database, enqueue, mediaDir: folder },
		backups: { backups: {} as never, queue: { enqueue } },
		refresh: { database, enqueue },
		filesystem: { queue: { enqueue } },
		tasks: createTaskService({ database, timeZone: "UTC", queue: { enqueue, requestStop: async () => {} } }),
		users: createUsersService(database),
		media: { database, storage, staticAuthDisabled: true },
		videos: { database, mediaDir: folder, sponsorBlock: {} as never },
		search: { database, storage, booksEnabled: async () => false },
	});
	return { database, auth, app };
}
type Opened = ReturnType<typeof openApp>;

function account(database: Database, username: string, isStaff = false): Promise<number> {
	return insertAccount(database.db, { username, passwordHash: DJANGO_HASHES.scrypt, isStaff, isSuperuser: false });
}

async function signIn({ app }: Opened, username: string, password = DJANGO_PASSWORD): Promise<CookieJar> {
	const response = await app.request("/api/user/login/", {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({ username, password }),
	});
	expect(response.status).toBe(204);
	return new CookieJar().store(response);
}

const session = (jar: CookieJar): Record<string, string> => ({
	Cookie: jar.header(),
	"X-CSRFToken": jar.cookies.get("csrftoken") ?? "",
	"Content-Type": "application/json",
});

const create = ({ app }: Opened, headers: Record<string, string>, name: unknown = "Safari") =>
	app.request(PATH, { method: "POST", headers, body: JSON.stringify({ name }) });

async function createKey(h: Opened, jar: CookieJar, name = "Safari"): Promise<Created> {
	const response = await create(h, session(jar), name);
	expect(response.status).toBe(201);
	return (await response.json()) as Created;
}

const withKey = (key: string, init: { method?: string; body?: unknown; headers?: Record<string, string> } = {}) => ({
	method: init.method ?? "GET",
	headers: { Authorization: `Extension ${key}`, "Content-Type": "application/json", ...init.headers },
	...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
});

const accountStatus = async ({ app }: Opened, key: string) =>
	(await app.request("/api/user/account/", withKey(key))).status;

async function names({ app }: Opened, jar: CookieJar): Promise<string[]> {
	const response = await app.request(PATH, { headers: { Cookie: jar.header() } });
	return ((await response.json()) as Listed).data.map(({ name }) => name);
}

const stored = async ({ database }: Opened, id: number) =>
	(await database.db.select().from(extensionKey).where(eq(extensionKey.id, id)))[0];

describe("extension keys", () => {
	let h: Opened;
	let ids: { admin: number; viewer: number; other: number };
	let admin: CookieJar;
	let viewer: CookieJar;

	beforeAll(async () => {
		h = openApp(await createMigratedPgliteDatabase());
		ids = {
			admin: await account(h.database, "admin", true),
			viewer: await account(h.database, "viewer"),
			other: await account(h.database, "other"),
		};
		await h.database.db.insert(apiToken).values({ key: TOKEN, created: new Date(), userId: ids.admin });
	});
	beforeEach(async () => {
		await h.database.db.delete(extensionKey);
		admin = await signIn(h, "admin");
		viewer = await signIn(h, "viewer");
	});
	afterAll(() => h.database.close());

	describe("creating, listing and revoking", () => {
		it("returns the key once, never cached, and stores only its digest", async () => {
			const response = await create(h, session(viewer), "  Safari on iPhone ");
			expect(response.status).toBe(201);
			expect(response.headers.get("Cache-Control")).toBe("max-age=0, no-cache, no-store, must-revalidate, private");
			const body = (await response.json()) as Created;
			expect(Object.keys(body)).toEqual(["id", "key", "name", "created"]);
			expect(body.key).toMatch(/^mtx_[0-9a-f]{64}$/);
			expect(body.name).toBe("Safari on iPhone");
			expect(new Date(body.created).toISOString()).toBe(body.created);
			const row = await stored(h, body.id);
			expect(row?.digest).toBe(createHash("sha256").update(body.key).digest("hex"));
			expect(JSON.stringify(row)).not.toContain(body.key.slice(4));
			const list = await h.app.request(PATH, { headers: { Cookie: viewer.header() } });
			expect(list.headers.get("Cache-Control")).toContain("no-store");
			expect(await list.json()).toEqual({
				data: [{ id: body.id, name: body.name, created: body.created, last_used: null }],
			});
		});

		it("needs a session and its CSRF token", async () => {
			const anonymous = await create(h, { "Content-Type": "application/json" });
			expect([anonymous.status, await anonymous.json()]).toEqual([403, MISSING]);
			const { "X-CSRFToken": _, ...withoutCsrf } = session(viewer);
			const forged = await create(h, withoutCsrf);
			expect([forged.status, await forged.json()]).toEqual([403, { detail: "CSRF Failed: CSRF token missing." }]);
			const { id } = await createKey(h, viewer);
			const revoke = await h.app.request(`${PATH}${id}/`, { method: "DELETE", headers: withoutCsrf });
			expect(revoke.status).toBe(403);
			expect(await stored(h, id)).toBeDefined();
		});

		it("is closed to API tokens and to keys", async () => {
			const { id, key } = await createKey(h, admin);
			const requests = [
				[PATH, "GET"],
				[PATH, "POST"],
				[`${PATH}${id}/`, "DELETE"],
			] as const;
			for (const [path, method] of requests) {
				const body = method === "POST" ? { name: "x" } : undefined;
				const byToken = await h.app.request(
					path,
					withKey("", { method, body, headers: { Authorization: `Token ${TOKEN}` } }),
				);
				expect([byToken.status, await byToken.json()]).toEqual([403, MISSING]);
				const byKey = await h.app.request(path, withKey(key, { method, body }));
				expect([byKey.status, await byKey.json()]).toEqual([403, NOT_ALLOWED]);
			}
			expect(await names(h, admin)).toEqual(["Safari"]);
		});

		it.each([
			[{}, { name: ["This field is required."] }],
			[{ name: "   " }, { name: ["This field may not be blank."] }],
			[{ name: null }, { name: ["This field may not be null."] }],
			[{ name: 5 }, { name: ["Not a valid string."] }],
			[{ name: "a\0b" }, { name: ["Null characters are not allowed."] }],
			[{ name: "x".repeat(81) }, { name: ["Ensure this field has no more than 80 characters."] }],
		])("refuses the body %j", async (body, errors) => {
			const response = await h.app.request(PATH, {
				method: "POST",
				headers: session(viewer),
				body: JSON.stringify(body),
			});
			expect([response.status, await response.json()]).toEqual([400, errors]);
		});

		it("counts characters, not UTF-16 units", async () => {
			expect((await createKey(h, viewer, "🦊".repeat(80))).name).toBe("🦊".repeat(80));
		});

		it("shows and revokes only the account's own keys, newest first", async () => {
			const first = await createKey(h, viewer, "first");
			await createKey(h, viewer, "second");
			const foreign = await createKey(h, admin, "foreign");
			expect(await names(h, viewer)).toEqual(["second", "first"]);
			const remove = (id: number | string) =>
				h.app.request(`${PATH}${id}/`, { method: "DELETE", headers: session(viewer) });
			for (const id of [foreign.id, 999_999, "9".repeat(30), "x", "current"]) {
				const response = await remove(id);
				expect([response.status, await response.json()], String(id)).toEqual([404, { detail: "Not found." }]);
			}
			expect(await accountStatus(h, foreign.key)).toBe(200);
			expect((await remove(first.id)).status).toBe(204);
			expect(await names(h, viewer)).toEqual(["second"]);
			const revoked = await h.app.request("/api/user/account/", withKey(first.key));
			expect([revoked.status, await revoked.json()]).toEqual([403, INVALID]);
		});

		it("lets a key delete itself", async () => {
			const { id, key } = await createKey(h, viewer);
			expect((await h.app.request(CURRENT, withKey(key, { method: "DELETE" }))).status).toBe(204);
			expect(await stored(h, id)).toBeUndefined();
			const again = await h.app.request(CURRENT, withKey(key, { method: "DELETE" }));
			expect([again.status, await again.json()]).toEqual([403, INVALID]);
		});
	});

	describe("signing in with a key", () => {
		it("answers as the key's account without CSRF, whatever cookie comes along", async () => {
			const { key } = await createKey(h, viewer);
			const response = await h.app.request("/api/user/account/", withKey(key, { headers: { Cookie: admin.header() } }));
			expect(await response.json()).toMatchObject({ id: ids.viewer, can_manage_app: false, extension_keys: 1 });
			expect(response.headers.getSetCookie()).toEqual([]);
			const write = await h.app.request("/api/channel/request/", withKey(key, { method: "POST", body: {} }));
			expect(write.status).toBe(400);
		});

		it("never falls back to the session when the key does not count", async () => {
			const { key } = await createKey(h, admin);
			const headers = [
				"Extension",
				"Extension ",
				"extension mtx_",
				`Extension ${"0".repeat(68)}`,
				`Extension mtx_${"0".repeat(64)}`,
				`Extension ${key.toUpperCase()}`,
				`Extension ${key} ${key}`,
				`Extension ${key}, Token ${TOKEN}`,
				`Extension,${key}`,
				`Extension=${key}`,
				`Extension "${key}"`,
			];
			for (const Authorization of headers) {
				for (const path of ["/api/user/account/", "/api/health/", "/api/user/login/"]) {
					const response = await h.app.request(path, { headers: { Authorization, Cookie: admin.header() } });
					expect([response.status, await response.json()], `${path} ${Authorization}`).toEqual([403, INVALID]);
				}
			}
			expect(
				(await h.app.request("/api/user/account/", withKey("", { headers: { Authorization: `eXtEnSiOn  ${key}` } })))
					.status,
			).toBe(200);
		});

		it("leaves other schemes as they were", async () => {
			const status = async (Authorization: string, cookie = "") =>
				(await h.app.request("/api/user/account/", { headers: { Authorization, Cookie: cookie } })).status;
			expect(await status(`Token ${TOKEN}`)).toBe(200);
			expect(await status("Token wrong")).toBe(403);
			expect(await status("Token wrong", viewer.header())).toBe(200);
			expect(await status("Extensions x", viewer.header())).toBe(200);
			expect(await status("Basic eDp5", viewer.header())).toBe(200);
			const { key } = await createKey(h, viewer);
			expect(await status(`Token ${key}`)).toBe(403);
			expect(await status(`Bearer ${key}`)).toBe(403);
		});

		it("reads the account's role on every request", async () => {
			const { key } = await createKey(h, viewer);
			const read = async () => (await h.app.request("/api/appsettings/cookie/", withKey(key))).status;
			const setStaff = (isStaff: boolean) =>
				h.database.db.update(appUser).set({ isStaff }).where(eq(appUser.id, ids.viewer));
			expect(await read()).toBe(403);
			await setStaff(true);
			expect(await read()).toBe(200);
			await setStaff(false);
			expect(await read()).toBe(403);
			const [group] = await h.database.db.insert(userGroup).values({ name: "admin" }).returning();
			await h.database.db.insert(userGroupMember).values({ userId: ids.viewer, groupId: group?.id ?? 0 });
			expect(await read()).toBe(200);
			await h.database.db.delete(userGroup);
			expect(await read()).toBe(403);
		});
	});

	describe("endpoints", () => {
		const ALLOWED: readonly [method: string, path: string, status: number, body?: unknown][] = [
			["GET", "/api/user/account/", 200],
			["GET", "/api/health/features/", 200],
			["GET", "/api/channel/request/", 200],
			["POST", "/api/channel/request/", 400, { url: "" }],
			["GET", "/api/channel/search/?q=nothing", 404],
			["POST", `/api/channel/${CHANNEL}/follow/`, 404],
			["DELETE", `/api/channel/${CHANNEL}/follow/`, 200],
			["POST", "/api/channel/", 400, {}],
			["GET", `/api/video/${VIDEO}/`, 404],
			["GET", "/api/video/ard.abc123/", 404],
			["GET", `/api/download/${VIDEO}/`, 404],
			["POST", "/api/download/", 200, { data: [{ youtube_id: VIDEO, status: "pending" }] }],
			["GET", `/api/playlist/${PLAYLIST}/`, 404],
			["GET", "/api/playlist/WL/", 404],
			["POST", "/api/playlist/", 200, { data: [{ playlist_id: PLAYLIST, playlist_subscribed: true }] }],
			["POST", `/api/playlist/${PLAYLIST}/`, 404, { playlist_subscribed: false }],
			["GET", "/api/appsettings/cookie/", 200],
			["PUT", "/api/appsettings/cookie/", 200, { cookie: "x" }],
			["DELETE", CURRENT, 204],
		];

		it("reaches every route the extension uses", async () => {
			const { key } = await createKey(h, admin);
			const answers: unknown[] = [];
			for (const [method, path, , body] of ALLOWED) {
				const response = await h.app.request(path, withKey(key, { method, body }));
				answers.push([method, path, response.status]);
			}
			expect(answers).toEqual(ALLOWED.map(([method, path, status]) => [method, path, status]));
		});

		it("refuses every other route the application registers", async () => {
			const samples: Record<string, string> = { channel_id: CHANNEL, video_id: VIDEO, playlist_id: PLAYLIST };
			// ":name{pattern}", whose pattern may hold braces of its own.
			const concrete = (path: string) =>
				path.replace(/:([a-z_]+)(\{(?:[^{}]|\{[^{}]*\})*\})?/g, (_, name: string) => samples[name] ?? "1");
			const paths = [...new Set(h.app.routes.map(({ path }) => concrete(path)))].filter((path) => !path.includes("*"));
			expect(paths.length).toBeGreaterThan(80);
			expect(paths.filter((path) => /[:{}]/.test(path))).toEqual([]);
			// An administrator's key, so every 403 is the gate's.
			let { key } = await createKey(h, admin);
			const admitted: string[] = [];
			for (const path of paths) {
				for (const method of ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"]) {
					const response = await h.app.request(path, withKey(key, { method }));
					const text = await response.text();
					// HEAD carries no body: a refused one still answers 403.
					const refused = response.status === 403 && (method === "HEAD" || text === JSON.stringify(NOT_ALLOWED));
					if (refused) continue;
					admitted.push(`${method} ${path}`);
					if (path === CURRENT) ({ key } = await createKey(h, admin));
				}
			}
			const expected = ALLOWED.map(([method, path]) => `${method} ${path.split("?")[0]}`).filter(
				(entry) => !entry.includes("ard.") && !entry.includes("/WL/"),
			);
			expect(admitted.toSorted()).toEqual(expected.toSorted());
		});

		it.each([
			["GET", "/api/appsettings/config/"],
			["POST", "/api/appsettings/config/"],
			["GET", "/api/appsettings/token/"],
			["DELETE", "/api/appsettings/token/"],
			["DELETE", "/api/appsettings/cookie/"],
			["POST", "/api/user/logout/"],
			["POST", "/api/user/login/"],
			["POST", "/api/user/firefox-proof/"],
			["GET", "/api/user/oidc/login/"],
			["GET", `/media/stream/${CHANNEL}/${VIDEO}.mp4`],
			["GET", "/api/health/"],
			["GET", "/"],
			["GET", "/api/no-such-route/"],
			// Near misses of the allowed ones.
			["HEAD", "/api/user/account/"],
			["get", "/api/user/account"],
			["GET", "/api/user/account//"],
			["GET", "//api/user/account/"],
			["GET", "/prefix/api/user/account/"],
			["GET", "/API/user/account/"],
			["GET", "/api/download/aggs/"],
			["GET", "/api/download/ignored/"],
			["POST", "/api/playlist/custom/"],
			["DELETE", `/api/playlist/${PLAYLIST}/`],
			["GET", "/api/video//"],
			["GET", `/api/video/${VIDEO}/progress/`],
			["GET", `/api/video/${VIDEO}%2Fprogress/`],
			["GET", `/api/video/${VIDEO}%0A/`],
			["GET", `/api/video/..%2F${VIDEO}/`],
			["POST", "/api/channel/follow-all/"],
			["POST", `/api/channel/${CHANNEL}%2Ffollow/`],
			["POST", `/api/channel/${CHANNEL}/`],
		])("refuses %s %s", async (method, path) => {
			const { key } = await createKey(h, admin);
			const response = await h.app.request(`http://localhost${path}`, withKey(key, { method }));
			expect(response.status).toBe(403);
			if (method !== "HEAD") expect(await response.json()).toEqual(NOT_ALLOWED);
		});

		it("matches the path the router matches, percent-encoding included", async () => {
			const { key } = await createKey(h, admin);
			expect((await h.app.request("/api/%75ser/account/", withKey(key))).status).toBe(200);
			expect((await h.app.request("/api/user/%6Cogout/", withKey(key, { method: "POST" }))).status).toBe(403);
			expect((await h.app.request("/api/user/account/../logout/", withKey(key, { method: "POST" }))).status).toBe(403);
		});
	});

	describe("the end of a key", () => {
		it("comes with a new password, also one set around the application", async () => {
			const { key, id } = await createKey(h, viewer);
			await h.database.db.execute(
				sql`UPDATE auth_account SET password = ${DJANGO_HASHES.pbkdf2_sha256} WHERE user_id = ${ids.viewer}`,
			);
			expect(await accountStatus(h, key)).toBe(403);
			expect(await stored(h, id)).toBeDefined();
			expect(await names(h, await signIn(h, "viewer"))).toEqual([]);

			const later = await createKey(h, await signIn(h, "viewer"));
			expect(await accountStatus(h, later.key)).toBe(200);
			await changePassword(h.database, "viewer", DJANGO_PASSWORD);
			expect(await accountStatus(h, later.key)).toBe(403);
			expect(await stored(h, later.id)).toBeUndefined();
		});

		it("does not come with signing out", async () => {
			const { key } = await createKey(h, viewer);
			expect((await h.app.request("/api/user/logout/", { method: "POST", headers: session(viewer) })).status).toBe(204);
			expect(await accountStatus(h, key)).toBe(200);
		});

		it("comes with the account's deletion", async () => {
			const userId = await account(h.database, "leaving");
			const { key, id } = await createKey(h, await signIn(h, "leaving"));
			await h.database.db.delete(appUser).where(eq(appUser.id, userId));
			expect(await accountStatus(h, key)).toBe(403);
			expect(await stored(h, id)).toBeUndefined();
		});

		it("comes after 90 days without use, counted from creation until the first", async () => {
			const { key, id } = await createKey(h, viewer);
			const set = (values: { created: Date; lastUsed: Date | null }) =>
				h.database.db.update(extensionKey).set(values).where(eq(extensionKey.id, id));
			const ago = (ms: number) => new Date(Date.now() - ms);
			await set({ created: ago(91 * DAY), lastUsed: null });
			expect(await accountStatus(h, key)).toBe(403);
			expect(await names(h, viewer)).toEqual([]);
			await set({ created: ago(400 * DAY), lastUsed: ago(91 * DAY) });
			expect(await accountStatus(h, key)).toBe(403);
			await set({ created: ago(400 * DAY), lastUsed: ago(89 * DAY) });
			expect(await accountStatus(h, key)).toBe(200);
			expect((await stored(h, id))?.lastUsed?.getTime()).toBeGreaterThan(Date.now() - HOUR);
		});

		it("records a use at most once an hour", async () => {
			const { key, id } = await createKey(h, viewer);
			await accountStatus(h, key);
			const first = (await stored(h, id))?.lastUsed;
			expect(first).toBeInstanceOf(Date);
			await accountStatus(h, key);
			expect((await stored(h, id))?.lastUsed).toEqual(first);
			const earlier = new Date(Date.now() - HOUR - 1000);
			await h.database.db.update(extensionKey).set({ lastUsed: earlier }).where(eq(extensionKey.id, id));
			await accountStatus(h, key);
			expect((await stored(h, id))?.lastUsed?.getTime()).toBeGreaterThan(earlier.getTime());
		});

		it("is not put off by requests the endpoint list refuses", async () => {
			const { key, id } = await createKey(h, viewer);
			const refused = async () => {
				const response = await h.app.request("/api/appsettings/config/", withKey(key));
				expect([response.status, await response.json()]).toEqual([403, NOT_ALLOWED]);
			};
			await refused();
			expect((await stored(h, id))?.lastUsed).toBeNull();
			const lastUsed = new Date(Date.now() - 89 * DAY);
			await h.database.db.update(extensionKey).set({ lastUsed }).where(eq(extensionKey.id, id));
			await refused();
			expect((await stored(h, id))?.lastUsed).toEqual(lastUsed);
		});
	});

	it("never logs a key", async () => {
		const spies = (["log", "info", "warn", "error", "debug"] as const).map((method) => vi.spyOn(console, method));
		try {
			const { key } = await createKey(h, admin);
			await accountStatus(h, key);
			await h.app.request("/api/appsettings/config/", withKey(key));
			// A failing database makes Hono log the error, whose query parameters Drizzle includes.
			const broken = openApp(await createMigratedPgliteDatabase());
			await broken.database.close();
			expect(await accountStatus(broken, key)).toBe(500);
			const lines = spies
				.flatMap((spy) => spy.mock.calls.flat())
				.map((value) =>
					value instanceof Error ? `${value.stack} ${JSON.stringify(value)} ${value.cause}` : JSON.stringify(value),
				);
			expect(lines.length).toBeGreaterThan(0);
			expect(lines.join("\n")).not.toContain(key.slice(4));
		} finally {
			for (const spy of spies) spy.mockRestore();
		}
	});
});

describe("extension keys of provider accounts", () => {
	it("work like their session: no password binds them, the role follows each sign-in", async () => {
		const { issuer, transport } = await createFakeIssuer();
		const database = await createMigratedPgliteDatabase();
		const settings = { ...SETTINGS, ...OIDC_SETTINGS };
		const h = openApp(database, createAuthService(database, settings, { oidcTransport: transport }));
		const signInWith = async (groups: string[]) => {
			const jar = new CookieJar();
			const start = await h.app.request("/api/user/oidc/login/");
			jar.store(start);
			const callback = issuer.authorize(start.headers.get("Location") ?? "", { sub: "subject", groups });
			return jar.store(await h.app.request(callback, { headers: { Cookie: jar.header() } }));
		};
		try {
			const jar = await signInWith(["yt-admins"]);
			const { key, id } = await createKey(h, jar);
			expect((await stored(h, id))?.credentialDigest).toBeNull();
			const canManage = async () =>
				((await (await h.app.request("/api/user/account/", withKey(key))).json()) as { can_manage_app: boolean })
					.can_manage_app;
			expect(await canManage()).toBe(true);
			await signInWith([]);
			expect(await canManage()).toBe(false);
			const [user] = await database.db.select().from(appUser);
			await changePassword(database, user?.username ?? "", "a new password");
			expect(await accountStatus(h, key)).toBe(403);
		} finally {
			await database.close();
		}
	});
});

const backends: { name: string; open(): Promise<Database> }[] = [
	{ name: "PGlite", open: createMigratedPgliteDatabase },
];
if (postgresUrl) {
	backends.push({
		name: "PostgreSQL",
		async open() {
			const database = connectPostgres(postgresSettingsFromUrl(postgresUrl));
			await resetDatabase(database);
			await migrateAtStartup(database);
			return database;
		},
	});
}

describe.each(backends)("concurrent requests on $name", ({ name, open }) => {
	let h: Opened;
	let jar: CookieJar;
	// The returned release runs once this block is done.
	beforeAll(async () => {
		const release =
			postgresUrl && name === "PostgreSQL" ? await holdTestDatabase(postgresSettingsFromUrl(postgresUrl)) : undefined;
		h = openApp(await open());
		await account(h.database, "viewer");
		await account(h.database, "other");
		jar = await signIn(h, "viewer");
		return release;
	}, 600_000);
	afterAll(() => h.database.close());

	it("record one use, however many arrive together", async () => {
		const { key, id } = await createKey(h, jar);
		const { db } = h.database;
		await db.execute(sql`CREATE TABLE key_write (id bigint)`);
		await db.execute(sql`
			CREATE OR REPLACE FUNCTION note_key_write() RETURNS trigger LANGUAGE plpgsql AS
			$$ BEGIN INSERT INTO key_write VALUES (NEW.id); RETURN NEW; END $$`);
		await db.execute(sql`
			CREATE TRIGGER note_key_write AFTER UPDATE ON extension_key FOR EACH ROW EXECUTE FUNCTION note_key_write()`);
		try {
			for (const lastUsed of [null, new Date(Date.now() - 2 * HOUR)]) {
				await db.update(extensionKey).set({ lastUsed }).where(eq(extensionKey.id, id));
				await db.execute(sql`DELETE FROM key_write`);
				const statuses = await Promise.all(Array.from({ length: 10 }, () => accountStatus(h, key)));
				expect(statuses).toEqual(Array(10).fill(200));
				expect(await h.database.rows(sql`SELECT count(*)::int AS writes FROM key_write`)).toEqual([{ writes: 1 }]);
			}
		} finally {
			await db.execute(sql`DROP FUNCTION note_key_write CASCADE`);
			await db.execute(sql`DROP TABLE key_write`);
			await db.delete(extensionKey).where(eq(extensionKey.id, id));
		}
	});

	it("keep at most 50 keys per account, dropping the least recently used", async () => {
		const bystander = await createKey(h, await signIn(h, "other"), "bystander");
		const keys: Created[] = [];
		for (let i = 0; i < 50; i += 1) keys.push(await createKey(h, jar, `key ${i}`));
		const [oldest, second] = keys as [Created, Created];
		// The oldest key is in use, so the next one goes first.
		await accountStatus(h, oldest.key);
		await createKey(h, jar, "one more");
		expect(await accountStatus(h, oldest.key)).toBe(200);
		expect(await accountStatus(h, second.key)).toBe(403);
		expect(await names(h, jar)).toHaveLength(50);

		const together = await Promise.all(Array.from({ length: 12 }, (_, i) => createKey(h, jar, `together ${i}`)));
		const left = await names(h, jar);
		expect(left).toHaveLength(50);
		expect(left.filter((name) => name.startsWith("together"))).toHaveLength(12);
		for (const { key } of together) expect(await accountStatus(h, key)).toBe(200);
		expect(await accountStatus(h, bystander.key)).toBe(200);
	});

	it("leave no key behind when the password changes at the same time", async () => {
		const creations = Array.from({ length: 6 }, () => create(h, session(jar)));
		await Promise.all([...creations, changePassword(h.database, "viewer", "another password")]);
		for (const response of await Promise.all(creations)) {
			if (response.status === 201) expect(await accountStatus(h, ((await response.json()) as Created).key)).toBe(403);
			else expect(response.status).toBe(403);
		}
		expect(await names(h, await signIn(h, "viewer", "another password"))).toEqual([]);
	});
});
