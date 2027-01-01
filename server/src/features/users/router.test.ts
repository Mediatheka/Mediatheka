import { eq, sql } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../../app.ts";
import type { Database } from "../../shared/db/client.ts";
import { createMigratedPgliteDatabase } from "../../shared/db/pglite.ts";
import { appUser, userGroup, userGroupMember, userSettings } from "../../shared/db/schema/index.ts";
import type { Authenticate } from "../../shared/middleware/auth.ts";
import { insertAccount } from "../auth/accounts.ts";
import { USER_CONFIG_DEFAULTS } from "./schema.ts";
import { createUsersService } from "./service.ts";

let database: Database;
let app: ReturnType<typeof createApp>;
let ids: { admin: number; viewer: number; member: number };

// Sign-in is features/auth's; these tests only need who is asking.
const authenticate: Authenticate = async (c) => {
	const as = c.req.header("X-Test-As") as keyof typeof ids | undefined;
	if (as === undefined) return { failure: "missing" };
	return { userId: ids[as], isAdmin: as !== "viewer" };
};

beforeEach(async () => {
	database = await createMigratedPgliteDatabase();
	const account = (username: string, isStaff: boolean) =>
		insertAccount(database.db, { username, passwordHash: null, isStaff, isSuperuser: isStaff });
	ids = {
		admin: await account("ci", true),
		viewer: await account("viewer", false),
		member: await account("member", false),
	};
	app = createApp({
		build: { version: "local", revision: "unknown" },
		start: "s1",
		authenticate,
		users: createUsersService(database),
		timeZone: "UTC",
	});
});

afterEach(() => database.close());

const get = (url: string, as?: string) => app.request(url, { headers: as ? { "X-Test-As": as } : {} });
const post = (as: string | undefined, body: string, contentType = "application/json") =>
	app.request("/api/user/me/", {
		method: "POST",
		headers: { "Content-Type": contentType, ...(as ? { "X-Test-As": as } : {}) },
		body,
	});

const stored = async (userId: number) =>
	(await database.db.select().from(userSettings).where(eq(userSettings.userId, userId)))[0]?.values;

const NOT_SIGNED_IN = { detail: "Authentication credentials were not provided." };

describe("GET /api/user/account/", () => {
	it("refuses anonymous requests like DRF", async () => {
		const response = await get("/api/user/account/");
		expect(response.status).toBe(403);
		expect(await response.json()).toEqual(NOT_SIGNED_IN);
	});

	it("answers the account's own record in AccountSerializer's shape", async () => {
		await database.db
			.update(appUser)
			.set({ lastLogin: sql`'2026-12-06 21:02:26.48168+00'::timestamptz` })
			.where(eq(appUser.id, ids.viewer));
		const response = await get("/api/user/account/", "viewer");
		expect(response.status).toBe(200);
		const body = (await response.json()) as object;
		expect(body).toEqual({
			id: ids.viewer,
			name: "viewer",
			is_superuser: false,
			is_staff: false,
			groups: [],
			user_permissions: [],
			last_login: "2026-12-06T21:02:26.481680Z",
			can_manage_app: false,
			can_administer: false,
			extension_keys: 1,
		});
		expect(Object.keys(body)).toEqual([
			"id",
			"name",
			"is_superuser",
			"is_staff",
			"groups",
			"user_permissions",
			"last_login",
			"can_manage_app",
			"can_administer",
			"extension_keys",
		]);
	});

	it("keeps is_staff raw and grants can_manage_app through the admin group, listing group IDs", async () => {
		const [editors] = await database.db.insert(userGroup).values({ name: "editors" }).returning();
		const [admin] = await database.db.insert(userGroup).values({ name: "admin" }).returning();
		await database.db.insert(userGroupMember).values([
			{ userId: ids.member, groupId: editors?.id ?? 0 },
			{ userId: ids.member, groupId: admin?.id ?? 0 },
		]);
		const body = await (await get("/api/user/account/", "member")).json();
		expect(body).toMatchObject({
			is_staff: false,
			is_superuser: false,
			groups: [editors?.id, admin?.id],
			user_permissions: [],
			last_login: null,
			can_manage_app: true,
			can_administer: true,
		});
		expect(await (await get("/api/user/account/", "admin")).json()).toMatchObject({
			id: ids.admin,
			name: "ci",
			is_staff: true,
			is_superuser: true,
			groups: [],
			can_manage_app: true,
		});
	});
});

describe("/api/user/me/", () => {
	it("refuses anonymous reads and writes like DRF", async () => {
		expect((await get("/api/user/me/")).status).toBe(403);
		const response = await post(undefined, JSON.stringify({ page_size: 5 }));
		expect(response.status).toBe(403);
		expect(await response.json()).toEqual(NOT_SIGNED_IN);
	});

	it("answers and stores the defaults for an account without settings", async () => {
		const response = await get("/api/user/me/", "viewer");
		expect(response.status).toBe(200);
		expect(await response.json()).toEqual(USER_CONFIG_DEFAULTS);
		expect(await stored(ids.viewer)).toEqual(USER_CONFIG_DEFAULTS);
	});

	it.each([
		["autoplay", true, false],
		["theater_mode", false, true],
		["playback_speed", 1, 1.7],
		["playback_speed", 1, 0.3],
		["playback_speed", 1, 1.1],
	] as const)("persists %s only for the signed-in account", async (key, initial, changed) => {
		expect((await post("viewer", JSON.stringify({ [key]: changed }))).status).toBe(200);
		expect(await (await get("/api/user/me/", "viewer")).json()).toMatchObject({ [key]: changed });
		expect(await (await get("/api/user/me/", "admin")).json()).toMatchObject({ [key]: initial });
	});

	it("rejects speeds outside the player slider choices", async () => {
		for (const playback_speed of [0, 1.25, 4.1, true]) {
			expect((await post("viewer", JSON.stringify({ playback_speed }))).status).toBe(400);
		}
	});

	it("returns migrated settings unchanged and keeps keys it does not answer", async () => {
		const migrated = {
			...USER_CONFIG_DEFAULTS,
			stylesheet: "midnight.css",
			paging: true,
			page_size: 24,
			sort_by: "mediasize",
			sort_order: "asc",
			view_style_home: "table",
			vid_type_filter: "shorts",
			grid_items: 5,
			hide_watched: null,
			hide_watched_channel: true,
			show_subed_only: false,
			show_followed_only: true,
			retired_setting: "kept",
		};
		await database.db
			.insert(userSettings)
			.values({ userId: ids.viewer, values: sql`${JSON.stringify(migrated)}::jsonb` });
		const { retired_setting: _, ...answered } = migrated;
		expect(await (await get("/api/user/me/", "viewer")).json()).toEqual(answered);
		expect(await stored(ids.viewer)).toEqual(migrated);
	});

	it("fills in missing keys and resets a retired sort on read, as get_config does", async () => {
		await database.db
			.insert(userSettings)
			.values({ userId: ids.viewer, values: sql`'{"page_size": 24, "sort_by": "views", "sort_order": "asc"}'::jsonb` });
		const expected = { ...USER_CONFIG_DEFAULTS, page_size: 24 };
		expect(await (await get("/api/user/me/", "viewer")).json()).toEqual(expected);
		expect(await stored(ids.viewer)).toEqual(expected);
	});

	it("merges a partial update and answers the whole configuration", async () => {
		const response = await post("viewer", JSON.stringify({ page_size: 24, hide_watched: true, is_staff: true }));
		expect(response.status).toBe(200);
		const expected = { ...USER_CONFIG_DEFAULTS, page_size: 24, hide_watched: true };
		expect(await response.json()).toEqual(expected);
		expect(await stored(ids.viewer)).toEqual(expected);
		expect(await (await get("/api/user/me/", "viewer")).json()).toEqual(expected);
		const [viewer] = await database.db.select().from(appUser).where(eq(appUser.id, ids.viewer));
		expect(viewer?.isStaff).toBe(false);
	});

	it("refuses invalid values with DRF's messages and stores nothing", async () => {
		const response = await post("viewer", JSON.stringify({ page_size: "many", grid_items: 9 }));
		expect(response.status).toBe(400);
		expect(await response.json()).toEqual({
			page_size: ["A valid integer is required."],
			grid_items: ["Ensure this value is less than or equal to 7."],
		});
		expect(await stored(ids.viewer)).toBeUndefined();
	});

	it("refuses bodies that are not an object", async () => {
		const list = await post("viewer", "[]");
		expect(list.status).toBe(400);
		expect(await list.json()).toEqual({ non_field_errors: ["Invalid data. Expected a dictionary, but got list."] });
		const nothing = await post("viewer", "null");
		expect(await nothing.json()).toEqual({ non_field_errors: ["No data provided"] });
	});

	it("answers DRF's parse errors", async () => {
		expect((await post("viewer", "{", "application/json")).status).toBe(400);
		const unsupported = await post("viewer", "x", "text/plain");
		expect(unsupported.status).toBe(415);
		expect(await unsupported.json()).toEqual({ detail: 'Unsupported media type "text/plain" in request.' });
	});

	it("reads an empty form field of a nullable setting as null", async () => {
		const response = await post("viewer", "hide_watched=&page_size=12", "application/x-www-form-urlencoded");
		expect(response.status).toBe(200);
		expect(await response.json()).toEqual({ ...USER_CONFIG_DEFAULTS, hide_watched: null, page_size: 12 });
	});

	it("keeps every account's settings to itself", async () => {
		await post("viewer", JSON.stringify({ page_size: 24 }));
		await post("member", JSON.stringify({ stylesheet: "light.css" }));
		expect(await (await get("/api/user/me/", "viewer")).json()).toEqual({ ...USER_CONFIG_DEFAULTS, page_size: 24 });
		expect(await (await get("/api/user/me/", "member")).json()).toEqual({
			...USER_CONFIG_DEFAULTS,
			stylesheet: "light.css",
		});
		expect(await (await get("/api/user/me/", "admin")).json()).toEqual(USER_CONFIG_DEFAULTS);
		expect(await stored(ids.viewer)).toEqual({ ...USER_CONFIG_DEFAULTS, page_size: 24 });
	});

	it("keeps concurrent updates of different keys", async () => {
		await Promise.all([
			post("viewer", JSON.stringify({ page_size: 24 })),
			post("viewer", JSON.stringify({ grid_items: 5 })),
			post("viewer", JSON.stringify({ paging: true })),
		]);
		expect(await stored(ids.viewer)).toEqual({ ...USER_CONFIG_DEFAULTS, page_size: 24, grid_items: 5, paging: true });
	});
});
