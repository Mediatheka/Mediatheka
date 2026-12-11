import { eq, sql } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../../app.ts";
import type { Database } from "../../shared/db/client.ts";
import { createPgliteDatabase } from "../../shared/db/pglite.ts";
import { appSettings } from "../../shared/db/schema/index.ts";
import { migrateAtStartup } from "../../shared/db/startup.ts";
import type { Authenticate } from "../../shared/middleware/auth.ts";
import { SETTINGS_DEFAULTS } from "./schema.ts";
import { createSettingsService } from "./service.ts";

const URL = "/api/appsettings/config/";
const FORBIDDEN = { detail: "You do not have permission to perform this action." };

// Sign-in is features/auth's; these tests only need who is asking.
const authenticate: Authenticate = async (c) => {
	const as = c.req.header("X-Test-As");
	if (as === "admin") return { userId: 1, isAdmin: true };
	if (as === "viewer") return { userId: 2, isAdmin: false };
	return { failure: "missing" };
};

let database: Database;
let app: ReturnType<typeof createApp>;
const themeFetch = vi.fn<typeof fetch>();
const themeUrl = "https://tweakcn.com/themes/example-theme";

beforeEach(async () => {
	themeFetch.mockReset();
	database = await createPgliteDatabase();
	await migrateAtStartup(database);
	app = createApp({
		build: { version: "local", revision: "unknown" },
		start: "s1",
		authenticate,
		settings: createSettingsService(database, { themeFetch }),
	});
});

afterEach(() => database.close());

const get = (as?: string) => app.request(URL, { headers: as ? { "X-Test-As": as } : {} });
const post = (as: string | undefined, body: string, contentType = "application/json") =>
	app.request(URL, {
		method: "POST",
		headers: { "Content-Type": contentType, ...(as ? { "X-Test-As": as } : {}) },
		body,
	});

const stored = async () => (await database.db.select().from(appSettings).where(eq(appSettings.id, 1)))[0]?.sections;

describe("GET /api/appsettings/config/", () => {
	it("refuses anonymous requests like DRF", async () => {
		const response = await get();
		expect(response.status).toBe(403);
		expect(await response.json()).toEqual({ detail: "Authentication credentials were not provided." });
	});

	it("answers every account, hiding the PO token provider from non-admins", async () => {
		await database.db.insert(appSettings).values({
			id: 1,
			sections: sql`${JSON.stringify({
				...SETTINGS_DEFAULTS,
				downloads: { ...SETTINGS_DEFAULTS.downloads, pot_provider_url: "http://pot:4416", extractor_lang: "de" },
			})}::jsonb`,
		});
		const admin = await get("admin");
		expect(admin.status).toBe(200);
		expect(await admin.json()).toEqual({
			...SETTINGS_DEFAULTS,
			downloads: { ...SETTINGS_DEFAULTS.downloads, pot_provider_url: "http://pot:4416" },
		});
		const viewer = await get("viewer");
		expect(viewer.status).toBe(200);
		expect(await viewer.json()).toEqual(SETTINGS_DEFAULTS);
	});

	it("creates the defaults on first access", async () => {
		expect(await (await get("viewer")).json()).toEqual(SETTINGS_DEFAULTS);
		expect(await stored()).toEqual(SETTINGS_DEFAULTS);
	});
});

describe("POST /api/appsettings/config/", () => {
	it("stores a global title filter for administrators only, compiled first, and hides it from other accounts", async () => {
		const save = (value: unknown, as = "admin") => post(as, JSON.stringify({ downloads: { title_filter: value } }));
		const filterOf = async (as: string) =>
			((await (await get(as)).json()) as typeof SETTINGS_DEFAULTS).downloads.title_filter;
		expect((await save("(?i)^live", "viewer")).status).toBe(403);
		const invalid = await save("(unclosed");
		expect(invalid.status).toBe(400);
		expect(await invalid.json()).toEqual({
			downloads: { title_filter: [expect.stringMatching(/^Invalid regular expression: /)] },
		});
		expect((await save(7)).status).toBe(400);
		// Settings stored before the filter existed answer without it.
		expect(await filterOf("admin")).toBeUndefined();
		// A pattern keeps its spaces: they are part of what it matches.
		expect((await save(" (?i)^live ")).status).toBe(200);
		expect(await filterOf("admin")).toBe(" (?i)^live ");
		expect(await filterOf("viewer")).toBeUndefined();
		for (const none of ["", null]) {
			expect((await save("x")).status).toBe(200);
			expect((await save(none)).status).toBe(200);
			expect(await filterOf("admin")).toBeNull();
		}
	});

	it("imports an installation theme once, serves it to viewers and clears it with Default", async () => {
		themeFetch.mockResolvedValueOnce(
			Response.json({
				name: "Example theme",
				cssVars: {
					theme: { radius: "0.5rem", "font-sans": '"Local Font", sans-serif' },
					light: { background: "#ffffff", admin: "#000000", primary: "url(https://example.com)" },
					dark: { background: "oklch(0.2 0 0)" },
				},
			}),
		);
		const update = (url: string | null, as = "admin") => post(as, JSON.stringify({ application: { theme_url: url } }));
		expect((await update(themeUrl, "viewer")).status).toBe(403);
		expect((await post(undefined, JSON.stringify({ application: { theme_url: themeUrl } }))).status).toBe(403);
		expect(themeFetch).not.toHaveBeenCalled();
		expect((await update(themeUrl)).status).toBe(200);
		const expected = {
			url: themeUrl,
			name: "Example theme",
			light: { radius: "0.5rem", "theme-font-sans": '"Local Font", sans-serif', background: "#ffffff" },
			dark: { radius: "0.5rem", "theme-font-sans": '"Local Font", sans-serif', background: "oklch(0.2 0 0)" },
		};
		expect(await (await get("viewer")).json()).toEqual({
			...SETTINGS_DEFAULTS,
			application: { custom_theme: expected },
		});
		expect((await post("admin", JSON.stringify({ application: { custom_theme: expected } }))).status).toBe(400);
		expect(await stored()).toMatchObject({ application: { custom_theme: expected } });
		expect(themeFetch).toHaveBeenCalledExactlyOnceWith(
			"https://tweakcn.com/r/themes/example-theme",
			expect.objectContaining({ redirect: "error", signal: expect.any(AbortSignal) }),
		);
		themeFetch.mockResolvedValueOnce(new Response(null, { status: 404 }));
		const failed = await update("https://tweakcn.com/themes/missing");
		expect(failed.status).toBe(400);
		expect(await failed.json()).toEqual({ error: "Theme not found on tweakcn." });
		expect(await stored()).toMatchObject({ application: { custom_theme: expected } });
		expect((await update(null)).status).toBe(200);
		expect(await stored()).toEqual(SETTINGS_DEFAULTS);
		expect(await (await get("viewer")).json()).toEqual(SETTINGS_DEFAULTS);
		expect(themeFetch).toHaveBeenCalledTimes(2);
	});

	it("lets only admins write", async () => {
		const anonymous = await post(undefined, JSON.stringify({ downloads: { limit_speed: 1000 } }));
		expect(anonymous.status).toBe(403);
		const viewer = await post("viewer", JSON.stringify({ downloads: { limit_speed: 1000 } }));
		expect(viewer.status).toBe(403);
		expect(await viewer.json()).toEqual(FORBIDDEN);
		expect(await stored()).toBeUndefined();
	});

	it("merges a partial update and answers the whole settings", async () => {
		const response = await post("admin", JSON.stringify({ downloads: { limit_speed: 1000 } }));
		expect(response.status).toBe(200);
		const expected = { ...SETTINGS_DEFAULTS, downloads: { ...SETTINGS_DEFAULTS.downloads, limit_speed: 1000 } };
		expect(await response.json()).toEqual(expected);
		expect(await stored()).toEqual(expected);
		expect(await (await get("admin")).json()).toEqual(expected);
	});

	it("rejects retired and unknown settings without storing anything", async () => {
		const retired = await post("admin", JSON.stringify({ downloads: { integrate_ryd: true, limit_speed: 5 } }));
		expect(retired.status).toBe(400);
		expect(await retired.json()).toEqual({ downloads: { error: "Unknown fields: integrate_ryd" } });
		const unknown = await post("admin", JSON.stringify({ nonsense: { a: 1 } }));
		expect(unknown.status).toBe(400);
		expect(await unknown.json()).toEqual({ error: "Unknown fields: nonsense" });
		const invalid = await post("admin", JSON.stringify({ subscriptions: { default_keep_latest: 0 } }));
		expect(await invalid.json()).toEqual({
			subscriptions: { default_keep_latest: ["Must be an integer from 1 to 2147483647 or null."] },
		});
		expect(await stored()).toBeUndefined();
	});

	it("answers an empty body with the unchanged settings", async () => {
		const response = await post("admin", "");
		expect(response.status).toBe(200);
		expect(await response.json()).toEqual(SETTINGS_DEFAULTS);
	});

	it("answers malformed JSON with DRF's parse error and data that is no object with 500", async () => {
		const malformed = await post("admin", "{");
		expect(malformed.status).toBe(400);
		expect(await malformed.json()).toEqual({ detail: expect.stringMatching(/^JSON parse error - /) });
		expect((await post("admin", "[1]")).status).toBe(500);
		expect((await post("admin", JSON.stringify({ downloads: 5 }))).status).toBe(500);
	});
});
