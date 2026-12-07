import { sql } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../../app.ts";
import type { Database } from "../../shared/db/client.ts";
import { createPgliteDatabase } from "../../shared/db/pglite.ts";
import { migrateAtStartup } from "../../shared/db/startup.ts";
import type { Authenticate } from "../../shared/middleware/auth.ts";
import { postgresCookieStore } from "../../shared/runtime/cookie-store.ts";
import { createYtDlp } from "../../shared/ytdlp/index.ts";
import { captureLog, fails, ok, replay } from "../../shared/ytdlp/testing/harness.ts";
import { getSettings, readStoredSettings } from "./service.ts";
import { applyStartupDefaults } from "./startup.ts";

// The cookie routes over the real runtime_value and app_settings tables; only YouTube is replayed, through the
// adapter's own driver path.

const URL = "/api/appsettings/cookie/";
const FORBIDDEN = { detail: "You do not have permission to perform this action." };
const LL = "https://www.youtube.com/playlist?list=LL";
const PLAYLIST = ok({ _type: "playlist", id: "LL", title: "Liked videos", entries: [] });
const REJECTED = fails("ERROR: [youtube:tab] LL: YouTube said: The playlist does not exist.");

const authenticate: Authenticate = async (c) => {
	const as = c.req.header("X-Test-As");
	if (as === "admin") return { userId: 1, isAdmin: true };
	if (as === "viewer") return { userId: 2, isAdmin: false };
	return { failure: "missing" };
};

function cookie(session: string | null = "session-secret-a", rotation = "rotation-1"): string {
	const prefix = "#HttpOnly_.youtube.com\tTRUE\t/\tTRUE\t0\t";
	const lines = ["# Netscape HTTP Cookie File"];
	if (session) lines.push(`${prefix}__Secure-3PSID\t${session}`);
	lines.push(`${prefix}__Secure-3PSIDTS\t${rotation}`);
	return `${lines.join("\n")}\n`;
}

let database: Database;
let driver: ReturnType<typeof replay>;
let logLines: string[];
let app: ReturnType<typeof createApp>;

beforeEach(async () => {
	database = await createPgliteDatabase();
	await migrateAtStartup(database);
	// The startup step creates the settings row whose cookie_import switch the routes flip.
	await applyStartupDefaults(database);
	driver = replay();
	const captured = captureLog();
	logLines = captured.lines;
	const ytdlp = createYtDlp({
		python: driver.python,
		cacheDir: driver.dir,
		settings: async () => (await getSettings(database)).downloads,
		store: postgresCookieStore(database, (tx) => readStoredSettings(tx, { lock: true })),
		log: captured.log,
		sleep: async () => {},
	});
	app = createApp({
		build: { version: "local", revision: "unknown" },
		start: "s1",
		authenticate,
		cookies: ytdlp.cookies,
	});
});

afterEach(() => database.close());

const request = (method: string, as?: string, body?: string, contentType = "application/json") =>
	app.request(URL, {
		method,
		headers: { ...(body === undefined ? {} : { "Content-Type": contentType }), ...(as ? { "X-Test-As": as } : {}) },
		body,
	});
const put = (body: unknown, as = "admin") => request("PUT", as, JSON.stringify(body));

const runtime = async () =>
	Object.fromEntries(
		(await database.rows(sql`SELECT key, value FROM runtime_value WHERE key LIKE 'cookie%' ORDER BY key`)).map(
			(row) => [String((row as { key: string }).key), String((row as { value: string }).value)],
		),
	);
const cookieImport = async () => (await getSettings(database)).downloads.cookie_import;
const probes = () => driver.requests().filter((entry) => entry.url === LL);

describe("access", () => {
	it.each(["GET", "POST", "PUT", "DELETE"])("%s is admin only, as AdminOnly", async (method) => {
		const anonymous = await request(method);
		expect(anonymous.status).toBe(403);
		expect(await anonymous.json()).toEqual({ detail: "Authentication credentials were not provided." });
		const viewer = await request(method, "viewer", method === "PUT" ? JSON.stringify({ cookie: "x" }) : undefined);
		expect(viewer.status).toBe(403);
		expect(await viewer.json()).toEqual(FORBIDDEN);
	});

	it("answers PATCH 405 after the admin check", async () => {
		const response = await request("PATCH", "admin");
		expect(response.status).toBe(405);
		expect(response.headers.get("Allow")).toBe("GET, POST, PUT, DELETE, HEAD, OPTIONS");
		expect(await response.json()).toEqual({ detail: 'Method "PATCH" not allowed.' });
	});
});

describe("GET", () => {
	it("reports the cookie switch without a validation", async () => {
		const response = await request("GET", "admin");
		expect(response.status).toBe(200);
		expect(await response.json()).toEqual({ cookie_enabled: false });
		expect(probes()).toHaveLength(0);
	});
});

describe("PUT", () => {
	it("validates the request like CookieUpdateSerializer", async () => {
		const cases: [unknown, object][] = [
			[{ cookie: "" }, { cookie: ["This field may not be blank."] }],
			[{ cookie: "  \n" }, { cookie: ["This field may not be blank."] }],
			[{}, { cookie: ["This field is required."] }],
			[{ cookie: null }, { cookie: ["This field may not be null."] }],
			[{ cookie: ["x"] }, { cookie: ["Not a valid string."] }],
			[{ cookie: "x", sync: "maybe" }, { sync: ["Must be a valid boolean."] }],
			[[], { non_field_errors: ["Invalid data. Expected a dictionary, but got list."] }],
		];
		for (const [body, errors] of cases) {
			const response = await put(body);
			expect(response.status).toBe(400);
			expect(await response.json()).toEqual(errors);
		}
		const malformed = await request("PUT", "admin", "{");
		expect(malformed.status).toBe(400);
		expect(probes()).toHaveLength(0);
		expect(await runtime()).toEqual({});
	});

	it("imports a valid cookie, enables it and reports the validation", async () => {
		driver.answer([PLAYLIST]);
		const response = await put({ cookie: `${cookie()}  ` });
		expect(response.status).toBe(200);
		const body = (await response.json()) as Record<string, unknown>;
		expect(body).toMatchObject({ cookie_enabled: true, status: true });
		expect(typeof body.validated).toBe("number");
		expect(typeof body.validated_str).toBe("string");
		expect(Object.keys(body).sort()).toEqual(["cookie_enabled", "status", "validated", "validated_str"]);
		// DRF trims the field before CookieHandler stores it.
		expect((await runtime()).cookie).toBe(cookie().trimEnd());
		expect(await cookieImport()).toBe(true);
		expect(probes()).toHaveLength(1);
		expect(await (await request("GET", "admin")).json()).toEqual(body);
	});

	it("revokes a cookie YouTube rejects and answers 400", async () => {
		driver.answer([REJECTED]);
		const response = await put({ cookie: cookie() });
		expect(response.status).toBe(400);
		expect(await response.json()).toEqual({ error: "[cookie]: import failed, not valid" });
		expect(await runtime()).toEqual({});
		expect(await cookieImport()).toBe(false);
	});

	it("reads form bodies like DRF, with sync False when missing", async () => {
		driver.answer([PLAYLIST]);
		const form = new URLSearchParams({ cookie: cookie() }).toString();
		const response = await request("PUT", "admin", form, "application/x-www-form-urlencoded");
		expect(response.status).toBe(200);
		expect(await cookieImport()).toBe(true);
	});

	it("answers a sync like CookieView._sync", async () => {
		const notImported = await put({ cookie: cookie(), sync: true });
		expect(notImported.status).toBe(409);
		expect(await notImported.json()).toEqual({ error: "[cookie]: sync needs an imported cookie" });

		driver.answer([PLAYLIST]);
		expect((await put({ cookie: cookie() })).status).toBe(200);

		const signedOut = await put({ cookie: cookie(null), sync: true });
		expect(signedOut.status).toBe(400);
		expect(await signedOut.json()).toEqual({ error: "[cookie]: sync without a login session" });

		// A rotation of the same session reuses the cached validation: no YouTube request.
		const rotated = await put({ cookie: cookie("session-secret-a", "rotation-2"), sync: true });
		expect(rotated.status).toBe(200);
		expect(await rotated.json()).toMatchObject({ cookie_enabled: true, status: true });
		expect((await runtime()).cookie).toContain("rotation-2");
		expect(probes()).toHaveLength(1);

		driver.answer([REJECTED]);
		const other = await put({ cookie: cookie("session-secret-b"), sync: true });
		expect(other.status).toBe(400);
		expect(await other.json()).toEqual({ error: "[cookie]: sync offered another, invalid session" });
		expect((await runtime()).cookie).toContain("session-secret-a");
	});
});

describe("POST", () => {
	it("validates once and reuses the cached answer", async () => {
		await database.rows(sql`INSERT INTO runtime_value (key, value) VALUES ('cookie', ${cookie()})`);
		driver.answer([PLAYLIST]);
		const first = await request("POST", "admin");
		expect(first.status).toBe(200);
		expect(await first.json()).toMatchObject({ cookie_enabled: false, status: true });
		expect((await request("POST", "admin")).status).toBe(200);
		expect(probes()).toHaveLength(1);
	});
});

describe("without a settings row", () => {
	const stored = async () =>
		(
			await database.rows(sql`SELECT sections->'downloads'->'cookie_import' AS value FROM app_settings WHERE id = 1`)
		)[0];

	it("creates the row with the switch on when a cookie is imported", async () => {
		await database.rows(sql`DELETE FROM app_settings`);
		driver.answer([PLAYLIST]);
		expect((await put({ cookie: cookie() })).status).toBe(200);
		expect(await stored()).toEqual({ value: true });
	});

	it("creates the row with the switch off when the cookie is revoked", async () => {
		driver.answer([PLAYLIST]);
		expect((await put({ cookie: cookie() })).status).toBe(200);
		await database.rows(sql`DELETE FROM app_settings`);
		expect((await request("DELETE", "admin")).status).toBe(204);
		expect(await stored()).toEqual({ value: false });
	});
});

describe("DELETE", () => {
	it("revokes the cookie, its state and the switch", async () => {
		driver.answer([PLAYLIST]);
		expect((await put({ cookie: cookie() })).status).toBe(200);
		const response = await request("DELETE", "admin");
		expect(response.status).toBe(204);
		expect(await response.text()).toBe("");
		expect(await runtime()).toEqual({});
		expect(await cookieImport()).toBe(false);
		expect(await (await request("GET", "admin")).json()).toEqual({ cookie_enabled: false });
	});
});

it("never logs cookie contents", async () => {
	driver.answer([PLAYLIST]);
	await put({ cookie: cookie() });
	await put({ cookie: cookie("session-secret-a", "rotation-2"), sync: true });
	await request("DELETE", "admin");
	expect(logLines.join("\n")).not.toMatch(/session-secret|rotation-/);
});
