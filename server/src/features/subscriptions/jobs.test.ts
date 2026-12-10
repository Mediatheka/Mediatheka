import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq, sql } from "drizzle-orm";
import { fromPglite, type PgBoss } from "pg-boss";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../../app.ts";
import type { PgliteDatabase } from "../../shared/db/pglite.ts";
import { createPgliteDatabase } from "../../shared/db/pglite.ts";
import { channel, channelFollow, playlist, playlistEntry, video } from "../../shared/db/schema/index.ts";
import { migrateAtStartup } from "../../shared/db/startup.ts";
import { createBoss, createTaskQueue, ensureQueues, type JobContext, type TaskQueue } from "../../shared/jobs/index.ts";
import { readJobs } from "../../shared/jobs/testing.ts";
import type { Authenticate } from "../../shared/middleware/auth.ts";
import { ok, replayedYtDlp } from "../../shared/ytdlp/testing/harness.ts";
import { insertAccount } from "../auth/accounts.ts";
import { applyStartupDefaults, createSettingsService } from "../settings/index.ts";
import { TASK_JOBS } from "../tasks/index.ts";
import type { IndexChannel } from "./channel-state.ts";
import { type SubscriptionJobsDeps, subscriptionJobs } from "./jobs.ts";
import type { QueueUrl } from "./subscribe.ts";

// The task bodies of update_subscribed, subscribe_to and index_playlists (download/src/subscriptions.py,
// channel/src/index.py), and the writing channel routes beyond the Django test files. yt-dlp answers are composed
// in the shape of the recorded flat listings of shared/ytdlp/fixtures.

const OWNER = `UC${"o".repeat(22)}`;
const PL = `PL${"p".repeat(16)}`;

let database: PgliteDatabase;
let boss: PgBoss;
let queue: TaskQueue;
let mediaDir: string;
let admin: number;
let queuedCalls: { urls: QueueUrl[]; options: { autoStart: boolean; restoreWindowIgnores?: boolean } }[];
let indexed: string[];
let progress: string[][];

const indexChannel: IndexChannel = async (channelId) => {
	indexed.push(channelId);
	await addChannel(channelId, { name: "Owner" }, true);
};

function context(stopAfter = Number.POSITIVE_INFINITY): JobContext {
	let checks = 0;
	return {
		taskId: "task",
		name: "update_subscribed",
		retryCount: 0,
		progress: async (lines) => {
			progress.push([...lines]);
		},
		checkpoint: async () => ++checks > stopAfter,
	};
}

function jobs(overrides: Partial<SubscriptionJobsDeps> = {}) {
	const deps: SubscriptionJobsDeps = {
		database,
		enqueue: queue.enqueue,
		timeZone: "UTC",
		ytdlp: {
			extractInfo: async () => {
				throw new Error("unexpected extractInfo");
			},
			listEntries: async () => {
				throw new Error("unexpected listEntries");
			},
		},
		resolveChannel: async () => OWNER,
		indexChannel,
		queueVideos: async (urls, options) => {
			queuedCalls.push({ urls, options });
			return urls.length;
		},
		observeChannel: async () => {
			throw new Error("unexpected observeChannel");
		},
		channelTabs: async () => ["streams"],
		sleep: async () => {},
		...overrides,
	};
	return Object.fromEntries(subscriptionJobs(deps).map((job) => [job.name, job]));
}

async function addChannel(
	id: string,
	fields: { name?: string; subscribed?: boolean; overrides?: Record<string, unknown>; tabs?: string[] | null } = {},
	ignoreExisting = false,
) {
	const insert = database.db.insert(channel).values({
		id,
		name: fields.name ?? id,
		description: "",
		active: true,
		subscribed: fields.subscribed ?? false,
		lastRefresh: 0,
		overrides: fields.overrides ?? {},
		metadata: fields.tabs === null ? {} : { channel_tabs: fields.tabs ?? ["videos"] },
		subscriptionSchedule: {},
		checkGeneration: 0,
		checkPolicy: "inherit",
	});
	await (ignoreExisting ? insert.onConflictDoNothing() : insert);
}

async function addPlaylist(id: string, fields: { name: string; subscribed: boolean; active?: boolean }) {
	await database.db.insert(playlist).values({
		id,
		name: fields.name,
		description: "",
		channelId: OWNER,
		channelName: fields.name,
		active: fields.active ?? true,
		subscribed: fields.subscribed,
		sortOrder: "top",
		playlistType: "regular",
		lastRefresh: 0,
		metadata: {},
	});
}

async function addVideo(id: string, channelId: string) {
	await database.db.insert(video).values({
		id,
		channelId,
		title: `archived ${id}`,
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

/** A flat playlist page as yt-dlp's youtube:tab extractor lists it. */
function playlistListing(id: string, entries: string[], thumbnail = `https://i.ytimg.com/pl/${id}.jpg`) {
	return {
		id,
		_type: "playlist",
		title: `Playlist ${id}`,
		channel: "Owner",
		channel_id: OWNER,
		description: "about it",
		thumbnails: [{ url: "https://i.ytimg.com/small.jpg" }, { url: thumbnail }],
		extractor_key: "YoutubeTab",
		entries: entries.map((entry) => ({
			_type: "url",
			ie_key: "Youtube",
			id: entry,
			url: `https://www.youtube.com/watch?v=${entry}`,
			title: `Title ${entry}`,
			channel: "Owner",
		})),
	};
}

async function updateSettings(subscriptions: Record<string, unknown>) {
	await createSettingsService(database).update({ subscriptions } as never);
}

async function queuedData(name: "download_pending" | "index_playlists" | "subscribe_to") {
	return (await readJobs(database, name)).map((job) => (job.data as { data: unknown }).data);
}

beforeEach(async () => {
	database = await createPgliteDatabase();
	await migrateAtStartup(database);
	await applyStartupDefaults(database);
	boss = createBoss({ db: fromPglite(database.client), backend: "pglite" }, { role: "web" });
	await boss.start();
	await ensureQueues(boss, TASK_JOBS.keys());
	queue = createTaskQueue({ database, boss, jobs: TASK_JOBS });
	mediaDir = await mkdtemp(join(tmpdir(), "subscriptions-jobs-"));
	admin = await insertAccount(database.db, { username: "boss", isStaff: true, isSuperuser: true, passwordHash: null });
	queuedCalls = [];
	indexed = [];
	progress = [];
});

afterEach(async () => {
	await boss.stop({ graceful: false });
	await database.close();
	await rm(mediaDir, { recursive: true, force: true });
});

describe("update_subscribed", () => {
	beforeEach(async () => {
		await addChannel("UCalpha", { name: "Alpha", subscribed: true, tabs: ["videos", "shorts", "streams"] });
		// A window replaces the regular page size and moves that query last; 0 skips a type.
		await addChannel("UCbravo", {
			name: "Bravo",
			subscribed: true,
			tabs: ["videos", "shorts"],
			overrides: { rolling_window_size: 3, subscriptions_channel_size: 5, subscriptions_shorts_channel_size: 0 },
		});
		await addChannel("UCcharlie", { name: "Charlie", subscribed: true, tabs: null });
		await addChannel("UCdelta", { name: "Delta", subscribed: false });
		await addPlaylist("PLsubscribed", { name: "A", subscribed: true });
		await addPlaylist("PLgone", { name: "B", subscribed: true, active: false });
		await addPlaylist("PLindexed", { name: "C", subscribed: false });
	});

	it("queues new uploads per page size and video type, then subscribed playlists", async () => {
		await updateSettings({ channel_size: 10, shorts_channel_size: 2, live_channel_size: 0 });
		const reconciled: number[] = [];
		const result = await jobs({
			reconcileWindows: async () => {
				reconciled.push(1);
			},
		}).update_subscribed?.run({}, context());
		expect(queuedCalls).toEqual([
			{
				urls: [
					{ type: "channel", url: "UCalpha", vid_type: "videos", limit: 10 },
					{ type: "channel", url: "UCalpha", vid_type: "shorts", limit: 2 },
					{ type: "channel", url: "UCbravo", vid_type: "videos", limit: 3 },
				],
				options: { autoStart: false },
			},
			{
				urls: [{ type: "playlist", url: "PLsubscribed", vid_type: "unknown", limit: null }],
				options: { autoStart: false, restoreWindowIgnores: true },
			},
		]);
		expect(result).toBe("Found 4 videos to add to the queue.");
		expect(reconciled).toEqual([1]);
		// Charlie had no tab list: the lookup found streams (disabled by live_channel_size 0) and stored them.
		const [charlie] = await database.db.select().from(channel).where(eq(channel.id, "UCcharlie"));
		expect((charlie?.metadata as Record<string, unknown> | undefined)?.channel_tabs).toEqual(["streams"]);
		expect(await queuedData("download_pending")).toEqual([]);
		expect(progress[0]).toEqual(["Checking channels and playlists."]);
	});

	it("starts the downloads when auto start is on and something was queued", async () => {
		await updateSettings({ auto_start: true });
		await jobs().update_subscribed?.run({}, context());
		expect(queuedCalls[0]?.options.autoStart).toBe(true);
		expect(await queuedData("download_pending")).toEqual([{ auto_only: true }]);
	});

	it("lists everything of a type whose page size is unset", async () => {
		await updateSettings({ channel_size: null });
		await jobs().update_subscribed?.run({}, context());
		expect(queuedCalls[0]?.urls[0]).toEqual({ type: "channel", url: "UCalpha", vid_type: "videos", limit: null });
	});

	it("a scheduled playlist scan checks only playlists", async () => {
		await jobs().update_subscribed?.run({ automatic: "playlists" }, context());
		expect(queuedCalls.map((call) => call.urls.map((url) => url.url))).toEqual([["PLsubscribed"]]);
	});

	it("a stopped scan skips the playlists", async () => {
		await jobs().update_subscribed?.run({}, context(0));
		expect(queuedCalls).toHaveLength(1);
	});

	it("checks the due channels one by one instead of scanning them all (#123)", async () => {
		const observed: string[] = [];
		const result = await jobs({
			observeChannel: async (urls) => {
				observed.push(String(urls[0]?.url));
				return { added: 1, entries: new Map([["videos", []]]), failure: null, discovered: new Set() };
			},
		}).update_subscribed?.run({ automatic: "channels" }, context());
		expect(observed.sort()).toEqual(["UCalpha", "UCbravo", "UCcharlie"]);
		expect(queuedCalls).toEqual([]);
		expect(result).toBe("Found 3 videos to add to the queue.");
	});

	it("fails on a stored window that is no valid size", async () => {
		await database.db
			.update(channel)
			.set({ overrides: { rolling_window_size: true } })
			.where(eq(channel.id, "UCalpha"));
		await expect(jobs().update_subscribed?.run({}, context())).rejects.toThrow("rolling_window_size");
	});
});

describe("subscribe_to a playlist", () => {
	it("indexes, subscribes and queues the whole playlist; the subscriber follows its owner", async () => {
		await updateSettings({ auto_start: true });
		const { ytdlp, driver } = replayedYtDlp();
		driver.answer([ok(playlistListing(PL, ["video000001", "video000002"]))]);
		const result = await jobs({ ytdlp }).subscribe_to?.run(
			{ url_str: `https://www.youtube.com/playlist?list=${PL}`, expected_type: "playlist", account_id: admin },
			context(),
		);
		expect(result).toBe("Subscribed to 1 playlist, queued 1 video.");
		const [requested] = driver.requests();
		expect(requested).toMatchObject({
			action: "extract",
			url: `https://www.youtube.com/playlist?list=${PL}`,
			params: { extract_flat: true, playlist_items: "::1" },
		});
		const [row] = await database.db.select().from(playlist).where(eq(playlist.id, PL));
		expect(row).toMatchObject({
			name: `Playlist ${PL}`,
			channelId: OWNER,
			channelName: "Owner",
			description: "about it",
			subscribed: true,
			playlistType: "regular",
			metadata: { playlist_thumbnail: `https://i.ytimg.com/pl/${PL}.jpg` },
		});
		const entries = await database.db.select().from(playlistEntry).where(eq(playlistEntry.playlistId, PL));
		expect(entries.map((entry) => [entry.videoId, entry.position, entry.title])).toEqual([
			["video000001", 0, "Title video000001"],
			["video000002", 1, "Title video000002"],
		]);
		expect(indexed).toEqual([OWNER]);
		expect(await database.db.$count(channelFollow, eq(channelFollow.userId, admin))).toBe(1);
		expect(queuedCalls).toEqual([
			{
				urls: [{ type: "playlist", url: PL, vid_type: "unknown", limit: null }],
				options: { autoStart: true, restoreWindowIgnores: true },
			},
		]);
		expect(await queuedData("download_pending")).toEqual([{ auto_only: true }]);
	});

	it("refuses a playlist where a channel was expected", async () => {
		await expect(jobs().subscribe_to?.run({ url_str: PL, expected_type: "channel" }, context())).rejects.toThrow(
			"expected channel url but got playlist",
		);
	});

	it("subscribes the channel of a video URL", async () => {
		const extractInfo = async (url: string) => {
			expect(url).toBe("https://www.youtube.com/watch?v=video000001");
			return { ok: true as const, value: { id: "video000001", channel_id: OWNER } };
		};
		await jobs({ ytdlp: { extractInfo, listEntries: async () => ({ ok: false }) as never } }).subscribe_to?.run(
			{ url_str: "https://www.youtube.com/watch?v=video000001", expected_type: "channel" },
			context(),
		);
		const [row] = await database.db.select().from(channel).where(eq(channel.id, OWNER));
		expect(row?.subscribed).toBe(true);
	});
});

describe("index_playlists", () => {
	it("indexes the channel's playlists that hold archived videos and skips failures", async () => {
		await addChannel(OWNER, { name: "Owner" });
		await addVideo("archived001", OWNER);
		const listings: Record<string, unknown> = {
			[`https://www.youtube.com/channel/${OWNER}/playlists?view=1&sort=dd&shelf_id=0`]: {
				id: OWNER,
				_type: "playlist",
				entries: [
					{ id: "PLkept", title: "Kept" },
					{ id: "PLempty", title: "Empty" },
					{ id: "PLbroken", title: "Broken" },
				],
			},
			"https://www.youtube.com/playlist?list=PLkept": playlistListing("PLkept", ["archived001", "missing0001"]),
			"https://www.youtube.com/playlist?list=PLempty": playlistListing("PLempty", ["missing0001"]),
			"https://www.youtube.com/playlist?list=PLbroken": { ...playlistListing("PLbroken", []), channel_id: null },
		};
		const art: [string, string | false][] = [];
		const result = await jobs({
			ytdlp: {
				extractInfo: async () => {
					throw new Error("unexpected");
				},
				listEntries: async (url) => ({ ok: true, value: listings[url] }) as never,
			},
			playlistArt: async (id, source) => {
				art.push([id, source]);
			},
		}).index_playlists?.run({ channel_id: OWNER }, context());
		expect(result).toBeNull();
		const rows = await database.db.select({ id: playlist.id }).from(playlist);
		expect(rows.map((row) => row.id)).toEqual(["PLkept"]);
		const entries = await database.db.select().from(playlistEntry).where(eq(playlistEntry.playlistId, "PLkept"));
		expect(entries.map((entry) => entry.videoId)).toEqual(["archived001", "missing0001"]);
		expect(art).toEqual([["PLkept", "https://i.ytimg.com/pl/PLkept.jpg"]]);
		expect(progress).toContainEqual([
			`${OWNER}: skip failed playlist import`,
			"Failed to extract Channel ID for Playlist",
		]);
		expect(progress[0]).toEqual(["Owner: Looking for Playlists"]);
		expect(progress).toContainEqual(["Owner: Looking for the channel's playlists", "Progress: 3/3"]);
	});
});

describe("channel routes", () => {
	const CH = `UC${"a".repeat(22)}`;

	function request(method: string, path: string, body?: unknown, user = "admin") {
		const authenticate: Authenticate = async (c) =>
			c.req.header("x-user") === "admin" ? { userId: admin, isAdmin: true } : { failure: "missing" };
		return createApp({
			build: { version: "local", revision: "unknown" },
			start: "s1",
			authenticate,
			channels: { database, mediaDir },
			subscriptions: { database, enqueue: queue.enqueue, timeZone: "Europe/Berlin", indexChannel },
		}).request(path, {
			method,
			headers: { "x-user": user, ...(body === undefined ? {} : { "Content-Type": "application/json" }) },
			...(body === undefined ? {} : { body: typeof body === "string" ? body : JSON.stringify(body) }),
		});
	}

	async function row() {
		const [found] = await database.db.select().from(channel).where(eq(channel.id, CH));
		return found;
	}

	it("seeds the fixed check plan on subscribe and drops it on unsubscribe", async () => {
		await addChannel(CH);
		await database.rows(
			sql`INSERT INTO task_schedule (name, schedule, task_config) VALUES ('channel_checks', '30 3 *', '{}')`,
		);
		const before = Date.now();
		expect((await request("POST", `/api/channel/${CH}/`, { channel_subscribed: true })).status).toBe(200);
		const next = (await row())?.nextSubscriptionCheck;
		expect(next && next.getTime() > before).toBe(true);
		const wall = new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/Berlin", hour: "2-digit", minute: "2-digit" });
		expect(wall.format(next ?? undefined)).toBe("03:30");
		const body = { data: [{ channel_id: CH, channel_subscribed: false }] };
		expect(await (await request("POST", "/api/channel/", body)).json()).toEqual(body);
		expect(await row()).toMatchObject({ subscribed: false, nextSubscriptionCheck: null, checkGeneration: 1 });
	});

	it("auto plans leave the next check to the adaptive schedule", async () => {
		await addChannel(CH);
		await request("POST", `/api/channel/${CH}/`, { channel_subscribed: true });
		expect(await row()).toMatchObject({ subscribed: true, nextSubscriptionCheck: null });
		const [policy] = await database.rows(sql`SELECT schedule FROM task_schedule WHERE name = 'channel_checks'`);
		expect(policy?.schedule).toBe("auto");
	});

	it("merges overrides, unsets nulls and starts the playlist indexing", async () => {
		await addChannel(CH, { overrides: { download_format: "x", autodelete_days: 3 } });
		const response = await request("POST", `/api/channel/${CH}/`, {
			channel_overwrites: { download_format: null, index_playlists: true, subscriptions_channel_size: "7" },
		});
		expect(await response.json()).toEqual({
			channel_overwrites: { download_format: null, index_playlists: true, subscriptions_channel_size: 7 },
		});
		expect((await row())?.overrides).toEqual({ index_playlists: true, subscriptions_channel_size: 7 });
		expect(await queuedData("index_playlists")).toEqual([{ channel_id: CH }]);
	});

	it("answers DRF's nested errors for overrides", async () => {
		await addChannel(CH);
		const unknown = await request("POST", `/api/channel/${CH}/`, { channel_overwrites: { nope: 1 } });
		expect([unknown.status, await unknown.json()]).toEqual([
			400,
			{ channel_overwrites: { error: "Unknown fields: nope" } },
		]);
		const invalid = await request("POST", `/api/channel/${CH}/`, { channel_overwrites: { rolling_window_size: -1 } });
		expect(await invalid.json()).toEqual({
			channel_overwrites: { rolling_window_size: ["Must be an integer from 1 to 2147483647 or null."] },
		});
		const regex = await request("POST", `/api/channel/${CH}/`, { channel_overwrites: { auto_ignore_filter: "(" } });
		expect(regex.status).toBe(400);
		// A verbose Python pattern, as stored by the Django server, saves and is the one the downloader runs.
		const verbose = await request("POST", `/api/channel/${CH}/`, {
			channel_overwrites: { auto_ignore_filter: "(?ix) boat\\w* | fish # water" },
		});
		expect(verbose.status).toBe(200);
		expect(await (await request("POST", "/api/channel/nope/", {})).json()).toEqual({
			error: "channel not found",
		});
	});

	it("answers Django's 500 page where Django fails", async () => {
		const page = await request("POST", "/api/channel/", { data: "nope" });
		expect(page.status).toBe(500);
		expect(page.headers.get("content-type")).toMatch(/^text\/html/);
		const bytes = Buffer.from(await page.arrayBuffer());
		// The recorded contract body (contract/cases/60-mutations.json channel-subscribe-invalid).
		expect([bytes.length, createHash("sha256").update(bytes).digest("hex")]).toEqual([
			145,
			"fd62a53afdd49595ccd111b6ac06466a1690e7c8da4aeb0e884b5e0f4e937624",
		]);
		expect(await (await request("POST", "/api/channel/", {})).json()).toEqual({ message: "missing expected data key" });
		expect((await request("POST", `/api/channel/${CH}/`, [])).status).toBe(404);
	});

	it("answers unsupported methods after the permission check", async () => {
		expect((await request("PUT", "/api/channel/", {}, "viewer")).status).toBe(403);
		const put = await request("PUT", "/api/channel/", {});
		expect([put.status, put.headers.get("allow")]).toEqual([405, "GET, POST, HEAD, OPTIONS"]);
		await addChannel(CH);
		expect((await request("PATCH", `/api/channel/${CH}/`, {})).status).toBe(405);
		expect((await request("GET", "/api/channel/request/1/approve/")).status).toBe(405);
	});
});
