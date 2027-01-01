import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq, sql } from "drizzle-orm";
import { fromPglite, type PgBoss } from "pg-boss";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../../app.ts";
import type { PgliteDatabase } from "../../shared/db/pglite.ts";
import { createMigratedPgliteDatabase } from "../../shared/db/pglite.ts";
import { appUser, channel, channelFollow, channelRequest, video } from "../../shared/db/schema/index.ts";
import { createBoss, createTaskQueue, ensureQueues, type TaskQueue } from "../../shared/jobs/index.ts";
import { readJobs } from "../../shared/jobs/testing.ts";
import type { Authenticate } from "../../shared/middleware/auth.ts";
import { insertAccount } from "../auth/accounts.ts";
import { applyStartupDefaults, createSettingsService } from "../settings/index.ts";
import { TASK_JOBS } from "../tasks/index.ts";
import type { IndexChannel } from "./channel-state.ts";
import { derivePreset, setWindow } from "./presets.ts";
import { fulfilRequests, MAX_PENDING_PER_USER } from "./requests.ts";
import { type SubscribeToData, subscriptionHandler } from "./subscribe.ts";

// Ported from django:channel/tests/test_presets.py, test_bulk_actions.py and test_requests.py. As there, the network
// boundary is the only double: indexing a channel that is not indexed creates the row change_subscribe would save.

const CH = `UC${"a".repeat(22)}`;
const CH2 = `UC${"b".repeat(22)}`;
const REQ = "/api/channel/request/";
const FOLLOW = "/api/channel/follow-all/";
const SUBSCRIBE = "/api/channel/subscribe-all/";

let database: PgliteDatabase;
let boss: PgBoss;
let queue: TaskQueue;
let mediaDir: string;
let users: Map<string, { userId: number; isAdmin: boolean }>;

const indexChannel: IndexChannel = async (channelId) => {
	await addChannel(channelId, { name: "New" }, { ignoreExisting: true });
};

function app() {
	// Stands in for the session and token resolver: x-user names the signed-in account.
	const authenticate: Authenticate = async (c) => users.get(c.req.header("x-user") ?? "") ?? { failure: "missing" };
	return createApp({
		build: { version: "local", revision: "unknown" },
		start: "s1",
		authenticate,
		channels: { database, mediaDir },
		subscriptions: { database, enqueue: queue.enqueue, timeZone: "UTC", indexChannel },
		videos: { database, mediaDir, sponsorBlock: async () => null },
	});
}

function request(user: string, method: string, path: string, body?: unknown) {
	return app().request(path, {
		method,
		headers: { "x-user": user, ...(body === undefined ? {} : { "Content-Type": "application/json" }) },
		...(body === undefined ? {} : { body: JSON.stringify(body) }),
	});
}

async function json<T = Record<string, unknown>>(response: Response, status = 200): Promise<T> {
	const text = await response.text();
	expect(response.status, text).toBe(status);
	return JSON.parse(text) as T;
}

async function addChannel(
	id: string,
	fields: { name?: string; subscribed?: boolean; active?: boolean; overrides?: Record<string, unknown> } = {},
	{ ignoreExisting = false } = {},
) {
	const insert = database.db.insert(channel).values({
		id,
		name: fields.name ?? "N",
		description: "",
		active: fields.active ?? true,
		subscribed: fields.subscribed ?? false,
		lastRefresh: 0,
		overrides: fields.overrides ?? {},
		metadata: { channel_tabs: ["videos"] },
		subscriptionSchedule: {},
		checkGeneration: 0,
		checkPolicy: "inherit",
	});
	await (ignoreExisting ? insert.onConflictDoNothing() : insert);
}

async function addVideo(id: string, channelId: string) {
	await database.db.insert(video).values({
		id,
		channelId,
		title: "t",
		lastRefresh: 0,
		videoType: "videos",
		active: true,
		duration: 1,
		mediaUrl: `${channelId}/${id}.mp4`,
		mediaSize: 1,
		tags: [],
		metadata: { streams: [] },
		podcast: false,
	});
}

async function account(name: string, admin: boolean): Promise<number> {
	const id = await insertAccount(database.db, {
		username: name,
		isStaff: admin,
		isSuperuser: admin,
		passwordHash: null,
	});
	users.set(name, { userId: id, isAdmin: admin });
	return id;
}

async function window(id = CH): Promise<unknown> {
	const [row] = await database.db.select({ overrides: channel.overrides }).from(channel).where(eq(channel.id, id));
	return (row?.overrides as Record<string, unknown> | undefined)?.rolling_window_size ?? null;
}

async function overridesOf(id: string) {
	const [row] = await database.db.select({ overrides: channel.overrides }).from(channel).where(eq(channel.id, id));
	return row?.overrides;
}

type Envelope = { data: Record<string, unknown> };

/** The data of every queued job of a task. */
async function queued(name: "extract_download" | "subscribe_to" | "download_pending" | "index_playlists") {
	return (await readJobs(database, name)).map((job) => (job.data as Envelope).data);
}

async function taskRuns(name: string): Promise<number> {
	const [row] = await database.rows(sql`SELECT count(*) AS count FROM task_run WHERE name = ${name}`);
	return Number(row?.count);
}

async function followers(channelId: string): Promise<string[]> {
	const rows = await database.db
		.select({ name: appUser.username })
		.from(channelFollow)
		.innerJoin(appUser, eq(appUser.id, channelFollow.userId))
		.where(eq(channelFollow.channelId, channelId));
	return rows.map((row) => row.name).sort();
}

function handler(data: SubscribeToData) {
	return subscriptionHandler(
		{
			database,
			enqueue: queue.enqueue,
			timeZone: "UTC",
			ytdlp: {
				extractInfo: async () => {
					throw new Error("no network in tests");
				},
				listEntries: async () => {
					throw new Error("no network in tests");
				},
			},
			resolveChannel: async () => CH,
			indexChannel,
			queueVideos: async () => 0,
			playlistArt: async () => {},
		},
		data,
	);
}

const subscribe = (url_str: string, extra: Omit<SubscribeToData, "url_str"> = {}) =>
	handler({ url_str, expected_type: "channel", ...extra }).subscribe();

async function updateSettings(subscriptions: Record<string, unknown>) {
	await createSettingsService(database).update({ subscriptions } as never);
}

async function requestRow() {
	const rows = await database.db.select().from(channelRequest);
	expect(rows).toHaveLength(1);
	return rows[0] as typeof channelRequest.$inferSelect;
}

beforeEach(async () => {
	database = await createMigratedPgliteDatabase();
	await applyStartupDefaults(database);
	boss = createBoss({ db: fromPglite(database.client), backend: "pglite" }, { role: "web" });
	await boss.start();
	await ensureQueues(boss, TASK_JOBS.keys());
	queue = createTaskQueue({ database, boss, jobs: TASK_JOBS });
	mediaDir = await mkdtemp(join(tmpdir(), "subscriptions-media-"));
	users = new Map();
});

afterEach(async () => {
	await boss.stop({ graceful: false });
	await database.close();
	await rm(mediaDir, { recursive: true, force: true });
});

describe("presets (test_presets.py)", () => {
	let alice: number;
	let admin: number;

	beforeEach(async () => {
		alice = await account("alice", false);
		admin = await account("boss", true);
		await account("boss2", true);
	});

	it("derives the preset from the stored overrides", () => {
		expect(derivePreset({})).toEqual({ preset: "archive_all", window: null });
		expect(derivePreset({ rolling_window_size: 5 })).toEqual({ preset: "keep_latest", window: 5 });
		expect(derivePreset({ download_format: "x" }).preset).toBe("custom");
		expect(derivePreset({ rolling_window_size: 5, index_playlists: true }).preset).toBe("custom");
	});

	it("refuses unknown library IDs before subscribing", async () => {
		for (const id of [
			"yt_series_PL1234567890123456",
			"yt_film_abcdefghijk",
			"yt_episode_PL1234567890123456_abcdefghijk",
			"yt_films_holder",
		])
			await expect(subscribe(id)).rejects.toThrow("original YouTube link");
		expect(await database.rows(sql`SELECT id FROM channel WHERE subscribed`)).toEqual([]);
	});
	it("subscribes the playlist series under both presets without resolving its uploader", async () => {
		const id = "yt_series_PL1234567890123456";
		await addChannel(id);
		await database.rows(sql`UPDATE channel SET kind='series' WHERE id=${id}`);
		await subscribe(id, { preset: "keep_latest", keep_latest: 3 });
		expect(await window(id)).toBe(3);
		await subscribe(id, { preset: "archive_all" });
		expect(await window(id)).toBeNull();
		expect(await queued("extract_download")).toMatchObject([
			{ youtube_ids: [{ type: "channel", url: id, vid_type: "videos", limit: 3 }] },
			{ youtube_ids: [{ type: "channel", url: id, vid_type: "videos", limit: null }] },
		]);
		expect(await database.rows(sql`SELECT id FROM channel WHERE subscribed`)).toEqual([{ id }]);
	});

	it("validates the Shorts override and preserves it through both video presets", async () => {
		await addChannel(CH);
		const path = `/api/channel/${CH}/`;
		const update = (size: unknown) =>
			request("boss", "POST", path, { channel_overwrites: { rolling_window_shorts_size: size } });
		for (const value of [0, -1, 1.5, true, "3", 2147483648]) expect((await update(value)).status).toBe(400);
		for (const value of [2147483647, null, 1]) {
			await json(await update(value));
			expect((await json(await request("boss", "GET", path))).channel_overwrites).toMatchObject({
				rolling_window_shorts_size: value,
			});
		}
		await subscribe(CH, { preset: "keep_latest", keep_latest: 2 });
		expect(await overridesOf(CH)).toEqual({ rolling_window_size: 2, rolling_window_shorts_size: 1 });
		await json(await request("boss", "POST", path, { preset: "archive_all" }));
		expect(await overridesOf(CH)).toEqual({ rolling_window_shorts_size: 1 });
	});

	it.each(["yt_series_PL1234567890123456", "ard.example"])("round-trips overrides without Shorts on %s", async (id) => {
		await addChannel(id, { overrides: { rolling_window_size: 4 } });
		const path = `/api/channel/${id}/`;
		const { channel_overwrites } = await json(await request("boss", "GET", path));
		expect(channel_overwrites).toMatchObject({ rolling_window_shorts_size: null });
		await json(await request("boss", "POST", path, { channel_overwrites }));
		await json(await request("boss", "POST", path, { channel_overwrites: { rolling_window_shorts_size: 2 } }), 400);
		expect(await overridesOf(id)).toEqual({ rolling_window_size: 4 });
	});

	it.each(["archive_all", "keep_latest"])("applies the %s default alongside a stored Shorts window", async (preset) => {
		await updateSettings({ default_preset: preset, default_keep_latest: 12 });
		const overrides = { rolling_window_shorts_size: 4 };
		for (const id of [CH, CH2]) await addChannel(id, { overrides });
		await json(await request("boss", "POST", `/api/channel/${CH}/`, { channel_subscribed: true }));
		await json(await request("boss", "POST", SUBSCRIBE));
		const [job] = await queued("subscribe_to");
		expect(job?.url_str).toBe(CH2);
		await handler(job as SubscribeToData).subscribe();
		for (const id of [CH, CH2]) {
			expect(await overridesOf(id)).toEqual(
				preset === "archive_all" ? overrides : { ...overrides, rolling_window_size: 12 },
			);
		}
		const jobs = await queued("extract_download");
		expect(jobs).toHaveLength(preset === "archive_all" ? 2 : 0);
		for (const job of jobs) expect(job.youtube_ids).toMatchObject([{ vid_type: "videos", limit: null }]);
	});

	it("keep_latest sets the window", async () => {
		await subscribe(CH, { preset: "keep_latest", keep_latest: 7 });
		expect(await window()).toBe(7);
		expect(await queued("extract_download")).toEqual([]);
	});

	it("archive_all clears the window and queues only regular videos", async () => {
		await addChannel(CH, { overrides: { rolling_window_size: 9 } });
		await subscribe(CH, { preset: "archive_all" });
		expect(await window()).toBeNull();
		const [job, ...rest] = await queued("extract_download");
		expect(rest).toEqual([]);
		expect(job?.youtube_ids).toEqual([{ type: "channel", url: CH, vid_type: "videos", limit: null }]);
		expect(job?.auto_start).toBe(false);
	});

	it("archive_all respects auto start", async () => {
		await updateSettings({ auto_start: true });
		await subscribe(CH, { preset: "archive_all" });
		const [job] = await queued("extract_download");
		expect(job?.auto_start).toBe(true);
	});

	it("custom changes nothing", async () => {
		await addChannel(CH, { overrides: { download_format: "x" } });
		await subscribe(CH, { preset: "custom" });
		expect(await overridesOf(CH)).toEqual({ download_format: "x" });
		expect(await queued("extract_download")).toEqual([]);
	});

	it("a subscription without a preset gets the global default", async () => {
		await subscribe(CH);
		expect(await window()).toBe(30);
		await updateSettings({ default_preset: "keep_latest", default_keep_latest: 12 });
		const other = `UC${"c".repeat(22)}`;
		await subscribe(other);
		expect(await window(other)).toBe(12);
	});

	it("a default archive_all queues on subscribe", async () => {
		await updateSettings({ default_preset: "archive_all" });
		await subscribe(CH);
		expect(await window()).toBeNull();
		expect(await queued("extract_download")).toHaveLength(1);
	});

	it("the default never opens a window over existing videos", async () => {
		await addChannel(CH);
		await addVideo("v".repeat(11), CH);
		await subscribe(CH);
		expect(await window()).toBeNull();
	});

	it("a resubscription keeps a configured channel", async () => {
		await addChannel(CH, { overrides: { rolling_window_size: 3 } });
		await subscribe(CH);
		expect(await window()).toBe(3);
	});

	const invalid = [
		{ preset: "bogus" },
		{ preset: "archive_all", keep_latest: 5 },
		{ preset: "keep_latest", keep_latest: 0 },
		{ preset: "keep_latest", keep_latest: "5" },
		{ preset: "keep_latest", keep_latest: 1.5 },
		{ preset: "keep_latest", keep_latest: true },
		{ keep_latest: 5 },
	];
	it.each(invalid)("rejects the invalid preset %j everywhere", async (payload) => {
		await json(await request("alice", "POST", REQ, { url: CH }), 201);
		const item = await requestRow();
		const z = `UC${"z".repeat(22)}`;
		await addChannel(z, { name: "Z" });
		expect((await request("boss", "POST", `${REQ}${item.id}/approve/`, payload)).status).toBe(400);
		expect(
			(
				await request("boss", "POST", "/api/channel/", {
					data: [{ channel_id: CH, channel_subscribed: true }],
					...payload,
				})
			).status,
		).toBe(400);
		expect((await request("boss", "POST", `/api/channel/${z}/`, { channel_subscribed: true, ...payload })).status).toBe(
			400,
		);
		expect((await requestRow()).status).toBe("pending");
		expect(await taskRuns("subscribe_to")).toBe(0);
	});

	it("names the failing preset fields like DRF", async () => {
		await addChannel(CH);
		expect(await json(await request("boss", "POST", `/api/channel/${CH}/`, { keep_latest: 5 }), 400)).toEqual({
			keep_latest: ["Only valid with preset keep_latest."],
		});
		expect(
			await json(await request("boss", "POST", `/api/channel/${CH}/`, { preset: "bogus", keep_latest: true }), 400),
		).toEqual({
			preset: ['"bogus" is not a valid choice.'],
			keep_latest: ["Must be an integer from 1 to 2147483647 or null."],
		});
	});

	it("approval stores the preset and applies it once the channel is indexed", async () => {
		await json(await request("alice", "POST", REQ, { url: CH }), 201);
		const item = await requestRow();
		await json(await request("boss", "POST", `${REQ}${item.id}/approve/`, { preset: "keep_latest", keep_latest: 11 }));
		const stored = await requestRow();
		expect([stored.preset, stored.presetSize]).toEqual(["keep_latest", 11]);
		// The queued task carries no preset: it comes from the request.
		expect(await queued("subscribe_to")).toEqual([{ url_str: CH, expected_type: "channel" }]);
		expect(await database.db.$count(channel)).toBe(0);
		await subscribe(CH);
		expect(await window()).toBe(11);
		expect(await followers(CH)).toEqual(["alice"]);
		expect(alice).toBeGreaterThan(0);
	});

	it("an approved archive_all queues after indexing, once", async () => {
		await json(await request("alice", "POST", REQ, { url: CH }), 201);
		const item = await requestRow();
		await json(await request("boss", "POST", `${REQ}${item.id}/approve/`, { preset: "archive_all" }));
		expect(await queued("extract_download")).toEqual([]);
		await subscribe(CH);
		expect(await window()).toBeNull();
		expect(await queued("extract_download")).toHaveLength(1);
		// A later resubscription does not queue again.
		await subscribe(CH);
		expect(await queued("extract_download")).toHaveLength(1);
	});

	it("an approved custom leaves the overrides empty", async () => {
		await json(await request("alice", "POST", REQ, { url: CH }), 201);
		const item = await requestRow();
		await json(await request("boss", "POST", `${REQ}${item.id}/approve/`, { preset: "custom" }));
		await subscribe(CH);
		expect(await overridesOf(CH)).toEqual({});
		expect(await queued("extract_download")).toEqual([]);
	});

	it("an approval without a preset uses the global default", async () => {
		await json(await request("alice", "POST", REQ, { url: CH }), 201);
		const item = await requestRow();
		await json(await request("boss", "POST", `${REQ}${item.id}/approve/`, {}));
		await subscribe(CH);
		expect(await window()).toBe(30);
	});

	it("approving an already indexed channel applies the preset now", async () => {
		await json(await request("alice", "POST", REQ, { url: CH }), 201);
		await addChannel(CH, { name: "Late" });
		const item = await requestRow();
		await json(await request("boss", "POST", `${REQ}${item.id}/approve/`, { preset: "keep_latest", keep_latest: 4 }));
		expect(await window()).toBe(4);
	});

	async function approvedArchiveAll() {
		await addChannel(CH, { name: "Late" });
		const [row] = await database.db
			.insert(channelRequest)
			.values({
				channelId: CH,
				url: `https://www.youtube.com/channel/${CH}`,
				status: "approved",
				reason: "",
				createdAt: new Date(),
				requestedById: alice,
				decidedById: admin,
				preset: "archive_all",
			})
			.returning({ id: channelRequest.id });
		await database.rows(sql`INSERT INTO channel_request_requester (request_id, user_id) VALUES (${row?.id}, ${alice})`);
	}

	it("fulfilling twice applies the preset once", async () => {
		await approvedArchiveAll();
		const deps = { database, enqueue: queue.enqueue };
		expect(await fulfilRequests(deps, CH)).toBe(true);
		await setWindow(database, CH, 7); // the admin changes the window afterwards
		expect(await fulfilRequests(deps, CH)).toBe(true);
		expect(await queued("extract_download")).toHaveLength(1);
		expect(await window()).toBe(7);
		expect(await followers(CH)).toEqual(["alice"]);
	});

	it("overlapping fulfilments apply the preset once", async () => {
		await approvedArchiveAll();
		const deps = { database, enqueue: queue.enqueue };
		const results = await Promise.all([fulfilRequests(deps, CH), fulfilRequests(deps, CH)]);
		expect(results).toEqual([true, true]);
		expect(await queued("extract_download")).toHaveLength(1);
	});

	it("a rejection ignores the preset", async () => {
		await json(await request("alice", "POST", REQ, { url: CH }), 201);
		const item = await requestRow();
		await json(await request("boss", "POST", `${REQ}${item.id}/reject/`, { preset: "archive_all" }));
		const stored = await requestRow();
		expect([stored.status, stored.preset]).toEqual(["rejected", null]);
	});

	it("the admin subscribe endpoint passes the preset and the subscriber", async () => {
		const body = { data: [{ channel_id: CH, channel_subscribed: true }], preset: "keep_latest", keep_latest: 8 };
		expect(await json(await request("boss", "POST", "/api/channel/", body))).toEqual(body);
		expect(await queued("subscribe_to")).toEqual([
			{ url_str: CH, expected_type: "channel", preset: "keep_latest", keep_latest: 8, account_id: admin },
		]);
	});

	it("the single channel route applies a preset and the default", async () => {
		const other = `UC${"d".repeat(22)}`;
		await addChannel(CH);
		await addChannel(other);
		const body = { channel_subscribed: true, preset: "keep_latest", keep_latest: 6 };
		expect(await json(await request("boss", "POST", `/api/channel/${CH}/`, body))).toEqual({
			preset: "keep_latest",
			keep_latest: 6,
			channel_subscribed: true,
		});
		expect(await window()).toBe(6);
		await json(await request("boss", "POST", `/api/channel/${other}/`, { channel_subscribed: true }));
		expect(await window(other)).toBe(30);
		// A preset alone configures without changing the subscription.
		await json(await request("boss", "POST", `/api/channel/${CH}/`, { preset: "archive_all" }));
		expect(await window()).toBeNull();
		expect(await queued("extract_download")).toHaveLength(1);
	});

	it("non-admins cannot subscribe, approve or set a preset", async () => {
		await addChannel(CH);
		await json(await request("alice", "POST", REQ, { url: `UC${"e".repeat(22)}` }), 201);
		const item = await requestRow();
		const body = { preset: "archive_all" };
		expect((await request("alice", "POST", `${REQ}${item.id}/approve/`, body)).status).toBe(403);
		const list = { data: [{ channel_id: CH, channel_subscribed: true }], ...body };
		expect((await request("alice", "POST", "/api/channel/", list)).status).toBe(403);
		expect((await request("alice", "POST", `/api/channel/${CH}/`, { channel_subscribed: true, ...body })).status).toBe(
			403,
		);
		const stored = await requestRow();
		expect([stored.preset, stored.status]).toEqual([null, "pending"]);
		expect(await taskRuns("subscribe_to")).toBe(0);
	});

	it("subscribing is global, following is per account", async () => {
		await addChannel(CH);
		await json(await request("boss", "POST", `/api/channel/${CH}/`, { channel_subscribed: true }));
		await json(await request("boss", "POST", `/api/channel/${CH}/follow/`));
		const [row] = await database.db.select().from(channel).where(eq(channel.id, CH));
		expect(row?.subscribed).toBe(true);
		for (const [user, followed] of [
			["boss", true],
			["boss2", false],
		] as const) {
			const data = await json(await request(user, "GET", `/api/channel/${CH}/`));
			expect(data.channel_subscribed).toBe(true);
			expect(data.channel_followed).toBe(followed);
		}
		await json(await request("boss2", "POST", `/api/channel/${CH}/follow/`));
		await json(await request("boss", "DELETE", `/api/channel/${CH}/follow/`));
		expect(await followers(CH)).toEqual(["boss2"]);
	});
});

describe("bulk actions (test_bulk_actions.py)", () => {
	const id = (letter: string) => `UC${letter.repeat(22)}`;
	let admin: number;

	beforeEach(async () => {
		await account("alice", false);
		admin = await account("boss", true);
		// Imported, already subscribed, gone, and unsubscribed with a window.
		const library: [string, Parameters<typeof addChannel>[1]][] = [
			["a", {}],
			["b", { subscribed: true }],
			["c", { active: false }],
			["d", { overrides: { rolling_window_size: 5 } }],
		];
		for (const [letter, fields] of library) {
			await addChannel(id(letter), fields);
			await addVideo(letter.repeat(11), id(letter));
		}
	});

	it("follow all fills only the caller's library", async () => {
		const alice = users.get("alice")?.userId ?? 0;
		await database.db.insert(channelFollow).values({ userId: alice, channelId: id("a"), createdAt: new Date() });
		expect((await json<{ data: unknown[] }>(await request("alice", "GET", "/api/video/"))).data).toHaveLength(1);
		expect(await json(await request("alice", "GET", FOLLOW))).toEqual({ count: 3 });
		expect(await json(await request("alice", "POST", FOLLOW))).toEqual({ count: 3 });
		expect(await json(await request("alice", "GET", FOLLOW))).toEqual({ count: 0 });
		expect((await json<{ data: unknown[] }>(await request("alice", "GET", "/api/video/"))).data).toHaveLength(4);
		expect(await database.db.$count(channelFollow, eq(channelFollow.userId, admin))).toBe(0);
		expect(await database.db.$count(channel, eq(channel.subscribed, true))).toBe(1);
		expect(await queued("subscribe_to")).toEqual([]);
	});

	it("validates subscribe all kinds for both preview and submission", async () => {
		await database.db
			.update(channel)
			.set({ kind: "series" })
			.where(eq(channel.id, id("d")));
		for (const method of ["GET", "POST"] as const) {
			expect((await request("boss", method, `${SUBSCRIBE}?kind=series,film`)).status).toBe(400);
			expect(await json(await request("boss", method, `${SUBSCRIBE}?kind=series,films`))).toMatchObject({
				count: 1,
				with_window: 1,
			});
		}
		expect(await queued("subscribe_to")).toEqual([{ url_str: id("d"), expected_type: "channel", account_id: admin }]);
	});

	it("subscribe all queues every available channel once", async () => {
		const expected = { count: 2, with_window: 1, default_preset: "keep_latest" };
		expect(await json(await request("boss", "GET", SUBSCRIBE))).toEqual(expected);
		expect(await queued("subscribe_to")).toEqual([]);
		expect(await json(await request("boss", "POST", SUBSCRIBE))).toEqual(expected);
		expect(await queued("subscribe_to")).toEqual([
			{ url_str: `${id("a")} ${id("d")}`, expected_type: "channel", account_id: admin },
		]);
	});

	it("counts either stored window once and preserves both on bulk subscription", async () => {
		for (const letter of ["a", "d"]) await setWindow(database, id(letter), 4, "shorts");
		for (const method of ["GET", "POST"])
			expect(await json(await request("boss", method, SUBSCRIBE))).toMatchObject({ count: 2, with_window: 2 });
		await handler({ url_str: `${id("a")} ${id("d")}`, expected_type: "channel", account_id: admin }).subscribe();
		expect(await overridesOf(id("a"))).toEqual({ rolling_window_shorts_size: 4 });
		expect(await overridesOf(id("d"))).toEqual({ rolling_window_shorts_size: 4, rolling_window_size: 5 });
	});

	it("subscribe all takes no preset", async () => {
		await json(await request("boss", "POST", SUBSCRIBE, { preset: "keep_latest", keep_latest: 1 }));
		const [job] = await queued("subscribe_to");
		expect(job && "preset" in job).toBe(false);
	});

	it("the subscribe all task keeps videos and follows", async () => {
		const ids = [id("a"), id("d")];
		await handler({ url_str: ids.join(" "), expected_type: "channel", account_id: admin }).subscribe();
		const rows = await database.db.select().from(channel).where(eq(channel.subscribed, true));
		expect(
			Object.fromEntries(rows.filter((row) => ids.includes(row.id)).map((row) => [row.id, row.overrides])),
		).toEqual({
			[id("a")]: {},
			[id("d")]: { rolling_window_size: 5 },
		});
		const follows = await database.db.select().from(channelFollow).where(eq(channelFollow.userId, admin));
		expect(new Set(follows.map((row) => row.channelId))).toEqual(new Set(ids));
		expect(await queued("extract_download")).toEqual([]);
	});

	it("subscribe all reports archive_all and an empty library", async () => {
		await database.db.delete(video);
		await database.db.delete(channel);
		await updateSettings({ default_preset: "archive_all" });
		const expected = { count: 0, with_window: 0, default_preset: "archive_all" };
		expect(await json(await request("boss", "GET", SUBSCRIBE))).toEqual(expected);
		expect(await json(await request("boss", "POST", SUBSCRIBE))).toEqual(expected);
		expect(await queued("subscribe_to")).toEqual([]);
	});

	it("subscribe all is admin only", async () => {
		expect((await request("alice", "GET", SUBSCRIBE)).status).toBe(403);
		expect((await request("alice", "POST", SUBSCRIBE)).status).toBe(403);
		expect(await queued("subscribe_to")).toEqual([]);
		for (const url of [FOLLOW, SUBSCRIBE]) expect((await request("nobody", "GET", url)).status).toBe(403);
	});
});

describe("channel requests (test_requests.py)", () => {
	beforeEach(async () => {
		await account("alice", false);
		await account("bob", false);
		await account("boss", true);
	});

	it("a bad address is 400 and stores nothing", async () => {
		for (const payload of [{ url: "https://example.com/@x" }, { url: "x".repeat(5000) }, {}, { url: CH, extra: 1 }]) {
			expect((await request("alice", "POST", REQ, payload)).status, JSON.stringify(payload)).toBe(400);
		}
		expect(await json(await request("alice", "POST", REQ, { url: "not a channel" }), 400)).toEqual({
			error: "invalid channel address",
		});
		expect(await json(await request("alice", "POST", REQ, {}), 400)).toEqual({ url: ["This field is required."] });
		expect(await json(await request("alice", "POST", REQ, { url: CH, extra: 1 }), 400)).toEqual({
			error: "Unknown fields: extra",
		});
		expect(await database.db.$count(channelRequest)).toBe(0);
	});

	it("stores a request as pending", async () => {
		const created = await json(await request("alice", "POST", REQ, { url: CH }), 201);
		expect(created.result).toBe("created");
		const item = await requestRow();
		expect([item.channelId, item.status, item.requestedById]).toEqual([CH, "pending", users.get("alice")?.userId]);
	});

	it("follows an indexed channel instead of requesting it", async () => {
		await addChannel(CH, { name: "Alpha" });
		expect(await json(await request("alice", "POST", REQ, { url: CH }))).toEqual({
			result: "indexed",
			channel_id: CH,
			request: null,
		});
		expect(await database.db.$count(channelRequest)).toBe(0);
		expect(await followers(CH)).toEqual(["alice"]);
	});

	it("merges duplicates into one row", async () => {
		await json(await request("alice", "POST", REQ, { url: CH }), 201);
		const again = await json(await request("alice", "POST", REQ, { url: CH }));
		expect(again.result).toBe("merged");
		const merged = await json(
			await request("bob", "POST", REQ, { url: `https://www.youtube.com/channel/${CH}/videos` }),
		);
		expect(merged.result).toBe("merged");
		const item = await requestRow();
		expect(item.requestedById).toBe(users.get("alice")?.userId);
		const [pending] = await json<{ data: { requesters: number }[] }>(
			await request("boss", "GET", `${REQ}pending/`),
		).then((body) => body.data);
		expect(pending?.requesters).toBe(2);
	});

	it("merges unresolved handles case-insensitively", async () => {
		await json(await request("alice", "POST", REQ, { url: "@Handle" }), 201);
		await json(await request("bob", "POST", REQ, { url: "https://youtube.com/@handle/videos" }));
		const item = await requestRow();
		expect(item.channelId).toBeNull();
		const [row] = await database.rows(sql`SELECT count(*) AS count FROM channel_request_requester`);
		expect(Number(row?.count)).toBe(2);
	});

	it("caps pending requests per account", async () => {
		for (let i = 0; i < MAX_PENDING_PER_USER; i++) {
			expect((await request("alice", "POST", REQ, { url: `@handle${String(i).padStart(3, "0")}` })).status).toBe(201);
		}
		expect(await json(await request("alice", "POST", REQ, { url: "@onetoomany" }), 429)).toEqual({
			error: "too many pending channel requests",
		});
		expect(await database.db.$count(channelRequest)).toBe(MAX_PENDING_PER_USER);
		// Repeating an own request is no new one.
		expect((await request("alice", "POST", REQ, { url: "@handle000" })).status).toBe(200);
		// The cap is per account.
		expect((await request("bob", "POST", REQ, { url: "@onetoomany" })).status).toBe(201);
	});

	it("decided requests free the cap", async () => {
		for (let i = 0; i < MAX_PENDING_PER_USER; i++) {
			await request("alice", "POST", REQ, { url: `@handle${String(i).padStart(3, "0")}` });
		}
		const [first] = await database.db.select().from(channelRequest).orderBy(channelRequest.id).limit(1);
		await json(await request("boss", "POST", `${REQ}${first?.id}/reject/`, {}));
		expect((await request("alice", "POST", REQ, { url: "@onetoomany" })).status).toBe(201);
	});

	it("shows requesters only their own requests", async () => {
		await request("alice", "POST", REQ, { url: CH });
		await request("bob", "POST", REQ, { url: CH2 });
		const mine = (await json<{ data: Record<string, unknown>[] }>(await request("alice", "GET", REQ))).data;
		expect(mine.map((item) => item.channel_id)).toEqual([CH]);
		expect(Object.keys(mine[0] ?? {}).sort()).toEqual(
			["channel_id", "created_at", "decided_at", "id", "reason", "status", "url"].sort(),
		);
		const bobs = (await json<{ data: Record<string, unknown>[] }>(await request("bob", "GET", REQ))).data;
		expect(bobs.map((item) => item.channel_id)).toEqual([CH2]);
		// A merged requester sees the shared row.
		await request("bob", "POST", REQ, { url: CH });
		expect((await json<{ data: unknown[] }>(await request("bob", "GET", REQ))).data).toHaveLength(2);
	});

	it("keeps decisions and the pending list for admins", async () => {
		await request("alice", "POST", REQ, { url: CH });
		const item = await requestRow();
		for (const user of ["alice", "bob"]) {
			expect((await request(user, "GET", `${REQ}pending/`)).status).toBe(403);
			for (const action of ["approve", "reject"]) {
				expect((await request(user, "POST", `${REQ}${item.id}/${action}/`, {})).status).toBe(403);
			}
		}
		expect((await requestRow()).status).toBe("pending");
		expect((await request("nobody", "GET", `${REQ}pending/`)).status).toBe(403);
	});

	it("lists only pending requests for admins", async () => {
		await request("alice", "POST", REQ, { url: CH });
		await request("bob", "POST", REQ, { url: CH });
		await request("bob", "POST", REQ, { url: CH2 });
		const [done] = await database.db.select().from(channelRequest).where(eq(channelRequest.channelId, CH2));
		await json(await request("boss", "POST", `${REQ}${done?.id}/reject/`, {}));
		const pending = (await json<{ data: Record<string, unknown>[] }>(await request("boss", "GET", `${REQ}pending/`)))
			.data;
		expect(pending.map((item) => [item.channel_id, item.requested_by, item.requesters])).toEqual([[CH, "alice", 2]]);
	});

	it("records a rejection with reason and decider", async () => {
		await request("alice", "POST", REQ, { url: CH });
		const item = await requestRow();
		const response = await json(await request("boss", "POST", `${REQ}${item.id}/reject/`, { reason: "off topic" }));
		expect(response).toMatchObject({ id: item.id, status: "rejected", reason: "off topic", requested_by: "alice" });
		expect(response.decided_at).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{6})?Z$/);
		const stored = await requestRow();
		expect([stored.status, stored.reason, stored.decidedById]).toEqual([
			"rejected",
			"off topic",
			users.get("boss")?.userId,
		]);
		expect(await taskRuns("subscribe_to")).toBe(0);
		expect(await database.db.$count(channelFollow)).toBe(0);
		const [own] = (await json<{ data: Record<string, unknown>[] }>(await request("alice", "GET", REQ))).data;
		expect([own?.status, own?.reason]).toEqual(["rejected", "off topic"]);
		expect(await json(await request("boss", "POST", `${REQ}${item.id}/approve/`, {}), 409)).toEqual({
			error: "already decided",
		});
		expect(await json(await request("boss", "POST", `${REQ}999999/reject/`, {}), 404)).toEqual({
			detail: "Not found.",
		});
		expect(
			await json(await request("boss", "POST", `${REQ}${item.id}/reject/`, { reason: "x".repeat(501) }), 400),
		).toEqual({ reason: ["Ensure this field has no more than 500 characters."] });
	});

	it("approval queues the admin's subscribe task", async () => {
		await request("alice", "POST", REQ, { url: CH });
		const item = await requestRow();
		const response = await json(await request("boss", "POST", `${REQ}${item.id}/approve/`, {}));
		expect(response.status).toBe("approved");
		expect(await taskRuns("subscribe_to")).toBe(1);
		const stored = await requestRow();
		expect([stored.status, stored.decidedById]).toEqual(["approved", users.get("boss")?.userId]);
		// The channel row does not exist yet: nobody follows until the task creates it.
		expect(await database.db.$count(channelFollow)).toBe(0);
	});

	it("the subscribe task makes every requester follow once the channel appears", async () => {
		await request("alice", "POST", REQ, { url: CH });
		await request("bob", "POST", REQ, { url: CH });
		const item = await requestRow();
		await json(await request("boss", "POST", `${REQ}${item.id}/approve/`, {}));
		await subscribe(CH);
		const [row] = await database.db.select().from(channel).where(eq(channel.id, CH));
		expect(row?.subscribed).toBe(true);
		expect(await followers(CH)).toEqual(["alice", "bob"]);
		expect((await requestRow()).followedAt).not.toBeNull();
		// Who unfollows stays unfollowed on later resubscriptions.
		await json(await request("bob", "DELETE", `/api/channel/${CH}/follow/`));
		await subscribe(CH);
		expect(await followers(CH)).toEqual(["alice"]);
	});

	it("the task resolves a request for an unresolved handle", async () => {
		await request("alice", "POST", REQ, { url: "@Handle" });
		const item = await requestRow();
		await json(await request("boss", "POST", `${REQ}${item.id}/approve/`, {}));
		expect(await queued("subscribe_to")).toEqual([{ url_str: item.url, expected_type: "channel" }]);
		await subscribe(item.url);
		expect((await requestRow()).channelId).toBe(CH);
		expect(await followers(CH)).toEqual(["alice"]);
	});

	it("approving an already indexed channel follows at once", async () => {
		await request("alice", "POST", REQ, { url: CH });
		await addChannel(CH, { name: "Late" });
		const item = await requestRow();
		await json(await request("boss", "POST", `${REQ}${item.id}/approve/`, {}));
		expect(await followers(CH)).toEqual(["alice"]);
	});

	it("deleting a requester removes their membership", async () => {
		await request("alice", "POST", REQ, { url: CH });
		await request("bob", "POST", REQ, { url: CH });
		await database.db.delete(appUser).where(eq(appUser.id, users.get("bob")?.userId ?? 0));
		const [row] = await database.rows(sql`SELECT count(*) AS count FROM channel_request_requester`);
		expect(Number(row?.count)).toBe(1);
		await database.db.delete(appUser).where(eq(appUser.id, users.get("alice")?.userId ?? 0));
		expect(await database.db.$count(channelRequest)).toBe(0);
	});
});
