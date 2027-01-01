import { mkdir, mkdtemp, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../../app.ts";
import type { Database } from "../../shared/db/client.ts";
import { createMigratedPgliteDatabase } from "../../shared/db/pglite.ts";
import {
	appSettings,
	appUser,
	channel,
	channelFollow,
	download,
	playlist,
	playlistEntry,
	subtitleFragment,
	userSettings,
	video,
	videoWatch,
} from "../../shared/db/schema/index.ts";
import type { Authenticate } from "../../shared/middleware/auth.ts";
import { runtimeQueue } from "../../shared/runtime/queue.ts";
import { insertAccount } from "../auth/accounts.ts";
import { PENDING_QUEUE } from "../downloads/service.ts";
import { followedChannelIds } from "./index.ts";
import { deleteChannel, listChannels } from "./service.ts";

// Ported from django:channel/tests/test_follows.py: the channel routes and the follow scoping they own.
// Video, playlist, stats, search and media cases of that file belong to those features' ports.

const CH_A = `UC${"a".repeat(22)}`;
const CH_B = `UC${"b".repeat(22)}`;
const CH_Z = `UC${"z".repeat(22)}`;
const VID_A = "aaaaaaaaaaa";
const VID_B = "bbbbbbbbbbb";
const PL_A = `PL${"a".repeat(16)}`;
const PL_B = `PL${"b".repeat(16)}`;
// owned by B but holds a video of A
const PL_MIX = `PL${"m".repeat(16)}`;
// ownerless custom playlist holding both channels' videos
const PL_CUSTOM = `PL${"c".repeat(16)}`;

type Harness = {
	database: Database;
	mediaDir: string;
	users: Map<string, { id: number; isAdmin: boolean }>;
	addUser(name: string, options?: { admin?: boolean; follows?: string[] }): Promise<number>;
	as(name: string | null, path: string, init?: RequestInit): Promise<Response>;
};

async function createHarness(): Promise<Harness> {
	const database = await createMigratedPgliteDatabase();
	const mediaDir = await mkdtemp(join(tmpdir(), "channels-media-"));
	const users = new Map<string, { id: number; isAdmin: boolean }>();
	// Stands in for the session and token resolver: x-user names the signed-in account.
	const authenticate: Authenticate = async (c) => {
		const name = c.req.header("x-user");
		const user = name === undefined ? undefined : users.get(name);
		return user ? { userId: user.id, isAdmin: user.isAdmin } : { failure: "missing" };
	};
	const app = createApp({
		build: { version: "local", revision: "unknown" },
		start: "s1",
		authenticate,
		channels: { database, mediaDir },
	});
	const db = database.db;

	for (const [id, name, videoId] of [
		[CH_A, "Alpha", VID_A],
		[CH_B, "Bravo", VID_B],
	] as const) {
		await db.insert(channel).values({
			id,
			name,
			description: "",
			active: true,
			subscribed: false,
			lastRefresh: 0,
			overrides: {},
			metadata: {},
			subscriptionSchedule: {},
			checkGeneration: 0,
			checkPolicy: "inherit",
		});
		await db.insert(video).values({
			id: videoId,
			channelId: id,
			title: `${name} mango`,
			lastRefresh: 0,
			videoType: "videos",
			active: true,
			duration: 100,
			mediaUrl: `channels/${id}/${videoId}.mp4`,
			mediaSize: 10,
			tags: [],
			metadata: { streams: [], subtitles: [{ media_url: `channels/${id}/${videoId}.en.vtt` }] },
			podcast: false,
		});
		await db.insert(subtitleFragment).values({
			videoId,
			language: "en",
			source: "user",
			position: 0,
			start: 0,
			end: 1,
			text: "mango secret",
			metadata: {},
		});
		await db.insert(download).values({
			id: `${videoId.slice(0, 10)}x`,
			channelId: id,
			title: "",
			status: "pending",
			videoType: "videos",
			timestamp: 0,
			metadata: {},
		});
		await mkdir(join(mediaDir, "channels", id), { recursive: true });
		await writeFile(join(mediaDir, "channels", id, `${videoId}.mp4`), "video");
		await writeFile(join(mediaDir, "channels", id, `${videoId}.en.vtt`), "WEBVTT");
	}
	for (const [id, name, owner, entries] of [
		[PL_A, "Plist A", CH_A, [VID_A]],
		[PL_B, "Plist B", CH_B, [VID_B]],
		[PL_MIX, "Plist Mix", CH_B, [VID_A, VID_B]],
		[PL_CUSTOM, "Plist Custom", "", [VID_A, VID_B]],
	] as const) {
		await db.insert(playlist).values({
			id,
			name,
			channelId: owner,
			channelName: "",
			active: true,
			subscribed: false,
			sortOrder: "top",
			playlistType: owner ? "regular" : "custom",
			lastRefresh: 0,
			metadata: {},
		});
		for (const [position, videoId] of entries.entries()) {
			await db.insert(playlistEntry).values({ playlistId: id, videoId, position, title: "" });
		}
	}

	async function addUser(name: string, { admin = false, follows = [] as string[] } = {}) {
		const id = await insertAccount(db, { username: name, passwordHash: null, isStaff: admin, isSuperuser: admin });
		users.set(name, { id, isAdmin: admin });
		for (const channelId of follows)
			await db.insert(channelFollow).values({ userId: id, channelId, createdAt: new Date() });
		return id;
	}

	return {
		database,
		mediaDir,
		users,
		addUser,
		as: async (name, path, init = {}) =>
			app.request(path, { ...init, headers: { ...(name === null ? {} : { "x-user": name }), ...init.headers } }),
	};
}

async function json(response: Response): Promise<Record<string, unknown>> {
	return (await response.json()) as Record<string, unknown>;
}

async function ids(response: Response, key = "channel_id"): Promise<Set<unknown>> {
	expect(response.status).toBe(200);
	return new Set(((await json(response)).data as Record<string, unknown>[]).map((item) => item[key]));
}

describe("channel follows", () => {
	let h: Harness;

	beforeEach(async () => {
		h = await createHarness();
		await h.addUser("alice", { follows: [CH_A] });
		await h.addUser("bob", { follows: [CH_B] });
		await h.addUser("boss", { admin: true, follows: [CH_A] });
	});

	afterEach(async () => {
		await h.database.close();
		await rm(h.mediaDir, { recursive: true, force: true });
	});

	it("does not scope the channel list, for admins neither", async () => {
		expect(await ids(await h.as("boss", "/api/channel/"))).toEqual(new Set([CH_A, CH_B]));
	});

	it("sorts channels without dropping the follow filter", async () => {
		const ids = async (query: string) =>
			((await json(await h.as("alice", `/api/channel/?${query}`))).data as Record<string, unknown>[]).map(
				(row) => row.channel_id,
			);
		expect(await ids("sort=name&order=desc")).toEqual([CH_B, CH_A]);
		const alice = h.users.get("alice");
		if (!alice) throw new Error("Missing test user");
		const second = await listChannels(
			h.database.db,
			{ userId: alice.id, followed: false, sort: "name", order: "desc" },
			{ limit: 1, offset: 1 },
		);
		expect(second.rows.map((row) => row.id)).toEqual([CH_A]);
		expect(second.count).toBe(2);
		expect(await ids("sort=videos&order=desc")).toEqual([CH_A, CH_B]);
		expect(await ids("sort=refreshed&followed=true")).toEqual([CH_A]);
		expect((await h.as("alice", "/api/channel/?sort=invalid")).status).toBe(400);
	});
	it("shows every channel with the caller's own follow state", async () => {
		for (const [name, mine, theirs] of [
			["alice", CH_A, CH_B],
			["bob", CH_B, CH_A],
		] as const) {
			const data = (await json(await h.as(name, "/api/channel/"))).data as Record<string, unknown>[];
			expect(Object.fromEntries(data.map((item) => [item.channel_id, item.channel_followed]))).toEqual({
				[mine]: true,
				[theirs]: false,
			});
		}
	});

	it("narrows the list to follows with followed=true", async () => {
		for (const [name, mine] of [
			["alice", CH_A],
			["bob", CH_B],
		] as const) {
			const response = await h.as(name, "/api/channel/?followed=true");
			const body = await json(response.clone());
			expect(await ids(response)).toEqual(new Set([mine]));
			expect((body.paginate as Record<string, unknown>).total_hits).toBe(1);
			const both = await json(await h.as(name, "/api/channel/?followed=false"));
			expect(both.data).toHaveLength(2);
		}
		expect(await ids(await h.as("boss", "/api/channel/?followed=true"))).toEqual(new Set([CH_A]));
		expect(await ids(await h.as("boss", "/api/channel/"))).toEqual(new Set([CH_A, CH_B]));
	});

	it("combines followed with the subscribed filter", async () => {
		await h.database.db.update(channel).set({ subscribed: true }).where(eq(channel.id, CH_A));
		expect(await ids(await h.as("alice", "/api/channel/?followed=true&filter=unsubscribed"))).toEqual(new Set());
		expect(await ids(await h.as("alice", "/api/channel/?followed=true&filter=subscribed"))).toEqual(new Set([CH_A]));
	});

	it("rejects an invalid followed value like DRF", async () => {
		const response = await h.as("alice", "/api/channel/?followed=maybe");
		expect(response.status).toBe(400);
		expect(await response.json()).toEqual({ followed: ["Must be a valid boolean."] });
	});

	const OPEN_PATHS = [`/api/channel/${CH_B}/`, `/api/channel/${CH_B}/aggs/`, `/api/channel/${CH_B}/nav/`];

	for (const path of OPEN_PATHS) {
		it(`opens ${path} outside the library to accounts and admins`, async () => {
			expect((await h.as("alice", path)).status).toBe(200);
			expect((await h.as("boss", path)).status).toBe(200);
		});

		it(`still needs authentication for ${path}`, async () => {
			const response = await h.as(null, path);
			expect(response.status).toBe(403);
			expect(await response.json()).toEqual({ detail: "Authentication credentials were not provided." });
		});
	}

	it("reports the content of an unfollowed channel in its nav", async () => {
		const nav = await json(await h.as("alice", `/api/channel/${CH_B}/nav/`));
		expect(nav.has_videos).toBe(true);
		expect(nav.has_playlists).toBe(true);
		expect(nav.has_pending).toBe(false);
	});

	it("still answers 404 for unknown channels", async () => {
		const detail = await h.as("alice", `/api/channel/${CH_Z}/`);
		expect(detail.status).toBe(404);
		expect(await detail.json()).toEqual({ error: "channel not found" });
		for (const path of [`/api/channel/${CH_Z}/aggs/`, `/api/channel/${CH_Z}/nav/`]) {
			const response = await h.as("alice", path);
			expect(response.status, path).toBe(404);
			expect(await response.json()).toEqual({ detail: "Not found." });
		}
	});

	it("lists every channel in discover with the minimum fields", async () => {
		const response = await h.as("alice", "/api/channel/discover/");
		expect(response.status).toBe(200);
		const data = (await json(response)).data as Record<string, unknown>[];
		const byId = Object.fromEntries(data.map((item) => [item.channel_id, item]));
		expect(Object.keys(byId).sort()).toEqual([CH_A, CH_B]);
		expect(byId[CH_A]?.channel_followed).toBe(true);
		expect(byId[CH_B]?.channel_followed).toBe(false);
		expect(Object.keys(byId[CH_B] ?? {}).sort()).toEqual(
			["kind", "channel_followed", "channel_id", "channel_name", "channel_thumb_url"].sort(),
		);
	});

	it("changes the library with follow and unfollow, never the subscription", async () => {
		const response = await h.as("alice", `/api/channel/${CH_B}/follow/`, { method: "POST" });
		expect(response.status).toBe(200);
		expect(await response.json()).toEqual({ channel_id: CH_B, channel_followed: true });
		expect((await h.as("alice", `/api/channel/${CH_B}/follow/`, { method: "POST" })).status).toBe(200);
		const alice = h.users.get("alice")?.id ?? 0;
		expect(await h.database.db.$count(channelFollow, eq(channelFollow.userId, alice))).toBe(2);
		expect(new Set(await followedChannelIds(h.database.db, alice))).toEqual(new Set([CH_A, CH_B]));
		expect((await json(await h.as("alice", `/api/channel/${CH_B}/`))).channel_followed).toBe(true);
		const [bravo] = await h.database.db.select().from(channel).where(eq(channel.id, CH_B));
		expect(bravo?.subscribed).toBe(false);
		for (let i = 0; i < 2; i += 1) {
			const unfollow = await h.as("alice", `/api/channel/${CH_A}/follow/`, { method: "DELETE" });
			expect(unfollow.status).toBe(200);
			expect(await unfollow.json()).toEqual({ channel_id: CH_A, channel_followed: false });
		}
		expect(await followedChannelIds(h.database.db, alice)).toEqual([CH_B]);
		const detail = await h.as("alice", `/api/channel/${CH_A}/`);
		expect(detail.status).toBe(200);
		expect((await json(detail)).channel_followed).toBe(false);
	});

	it("answers 404 for following an unknown channel", async () => {
		const response = await h.as("alice", `/api/channel/${CH_Z}/follow/`, { method: "POST" });
		expect(response.status).toBe(404);
		expect(await response.json()).toEqual({ detail: "Not found." });
	});

	it("keeps follows per account", async () => {
		const [alice, bob] = [h.users.get("alice")?.id ?? 0, h.users.get("bob")?.id ?? 0];
		await h.as("alice", `/api/channel/${CH_B}/follow/`, { method: "POST" });
		expect(await followedChannelIds(h.database.db, bob)).toEqual([CH_B]);
		await h.as("bob", `/api/channel/${CH_B}/follow/`, { method: "DELETE" });
		expect(new Set(await followedChannelIds(h.database.db, alice))).toEqual(new Set([CH_A, CH_B]));
		expect(await followedChannelIds(h.database.db, bob)).toEqual([]);
	});

	it("gives an account without follows an empty followed list but every channel to discover", async () => {
		await h.addUser("nobody");
		expect(await ids(await h.as("nobody", "/api/channel/?followed=true"))).toEqual(new Set());
		expect((await h.as("nobody", "/api/channel/discover/")).status).toBe(200);
	});

	it("keeps admin-only channel management from accounts", async () => {
		const response = await h.as("alice", `/api/channel/${CH_B}/`, { method: "DELETE" });
		expect(response.status).toBe(403);
		expect(await response.json()).toEqual({ detail: "You do not have permission to perform this action." });
	});

	it("hides the download queue tabs of the nav from accounts", async () => {
		expect((await json(await h.as("alice", `/api/channel/${CH_A}/nav/`))).has_pending).toBe(false);
		expect((await json(await h.as("boss", `/api/channel/${CH_A}/nav/`))).has_pending).toBe(true);
		expect((await json(await h.as("alice", `/api/channel/${CH_A}/nav/`))).has_videos).toBe(true);
	});

	it("drops the follows of a deleted account", async () => {
		const gone = await h.addUser("gone", { follows: [CH_A] });
		await h.database.db.delete(appUser).where(eq(appUser.id, gone));
		expect(await h.database.db.$count(channelFollow, eq(channelFollow.userId, gone))).toBe(0);
	});

	it("loads every channel request of the pages for an account that follows nothing", async () => {
		await h.addUser("carol");
		for (const path of [`/api/channel/${CH_B}/`, `/api/channel/${CH_B}/nav/`, `/api/channel/${CH_B}/aggs/`]) {
			expect((await h.as("carol", path)).status, path).toBe(200);
		}
		expect((await h.as("carol", `/api/channel/${CH_B}/follow/`, { method: "POST" })).status).toBe(200);
	});

	it("lets an admin without follows see every channel and open each", async () => {
		await h.addUser("lead", { admin: true });
		expect(await ids(await h.as("lead", "/api/channel/"))).toEqual(new Set([CH_A, CH_B]));
		expect(await ids(await h.as("lead", "/api/channel/?followed=true"))).toEqual(new Set());
		expect((await h.as("lead", `/api/channel/${CH_B}/`)).status).toBe(200);
	});
});

describe("follow-all", () => {
	let h: Harness;

	beforeEach(async () => {
		h = await createHarness();
		await h.addUser("alice", { follows: [CH_A] });
		await h.addUser("bob");
	});

	afterEach(async () => h.database.close());

	it("counts and follows only matching series", async () => {
		await h.database.db.update(channel).set({ kind: "series" }).where(eq(channel.id, CH_B));
		const path = "/api/channel/follow-all/?kind=series";
		expect(await json(await h.as("bob", `${path}&q=nonexistent`))).toEqual({ count: 0 });
		expect(await json(await h.as("bob", path))).toEqual({ count: 1 });
		expect(await json(await h.as("bob", path, { method: "POST" }))).toEqual({ count: 1 });
		expect(await followedChannelIds(h.database.db, h.users.get("bob")?.id ?? 0)).toEqual([CH_B]);
	});

	it("counts and then follows every unfollowed channel for the caller only", async () => {
		expect(await json(await h.as("alice", "/api/channel/follow-all/"))).toEqual({ count: 1 });
		expect(await json(await h.as("alice", "/api/channel/follow-all/", { method: "POST" }))).toEqual({ count: 1 });
		expect(await json(await h.as("alice", "/api/channel/follow-all/"))).toEqual({ count: 0 });
		expect(await json(await h.as("alice", "/api/channel/follow-all/", { method: "POST" }))).toEqual({ count: 0 });
		const alice = h.users.get("alice")?.id ?? 0;
		expect(new Set(await followedChannelIds(h.database.db, alice))).toEqual(new Set([CH_A, CH_B]));
		expect(await followedChannelIds(h.database.db, h.users.get("bob")?.id ?? 0)).toEqual([]);
		expect(await json(await h.as("bob", "/api/channel/follow-all/"))).toEqual({ count: 2 });
	});
});

describe("channel answers", () => {
	let h: Harness;

	beforeEach(async () => {
		h = await createHarness();
		await h.addUser("alice", { follows: [CH_A] });
		await h.addUser("boss", { admin: true });
	});

	afterEach(async () => {
		await h.database.close();
		await rm(h.mediaDir, { recursive: true, force: true });
	});

	it("shows the other window even when a stored size is malformed", async () => {
		await h.database.db
			.update(channel)
			.set({ overrides: { rolling_window_size: "bad", rolling_window_shorts_size: 8 } })
			.where(eq(channel.id, CH_A));
		expect((await json(await h.as("boss", `/api/channel/${CH_A}/`))).channel_overwrites).toMatchObject({
			rolling_window_size: null,
			rolling_window_shorts_size: 8,
		});
	});

	it("shows a channel in Django's wire shape", async () => {
		await h.database.db
			.update(channel)
			.set({
				description: null,
				lastRefresh: 1767225600,
				overrides: { rolling_window_size: 5, index_playlists: "false" },
				metadata: {
					channel_thumb_url: "https://yt3.example.com/thumb.jpg",
					channel_banner_url: "",
					channel_tags: ["contract", 7, null],
					channel_tabs: ["videos", "shorts"],
					channel_subs: 1000,
					podcasts: { lists: [] },
					extra: "dropped",
				},
			})
			.where(eq(channel.id, CH_A));
		const response = await h.as("alice", `/api/channel/${CH_A}/`);
		expect(response.headers.get("content-type")).toBe("application/json");
		expect(await response.text()).toBe(
			JSON.stringify({
				kind: "channel",
				channel_id: CH_A,
				channel_active: true,
				channel_banner_url: null,
				channel_thumb_url: `/media/thumb/channel/${CH_A}/thumb.jpg`,
				channel_tvart_url: null,
				channel_description: null,
				channel_last_refresh: "2026-01-01T00:00:00+00:00",
				channel_name: "Alpha",
				channel_overwrites: {
					auto_ignore_filter: null,
					rolling_window_size: 5,
					rolling_window_shorts_size: null,
					download_format: null,
					index_playlists: false,
					integrate_sponsorblock: null,
					subscriptions_channel_size: null,
					subscriptions_live_channel_size: null,
					subscriptions_shorts_channel_size: null,
				},
				channel_subscribed: false,
				channel_followed: true,
				channel_tags: ["contract", "7", null],
				channel_tabs: ["videos", "shorts"],
			}),
		);
		// Without tags in the metadata the field is left out; tabs default to videos.
		const bravo = await json(await h.as("alice", `/api/channel/${CH_B}/`));
		expect("channel_tags" in bravo).toBe(false);
		expect(bravo.channel_tabs).toEqual(["videos"]);
	});

	it("pages the list with the account's page size and Django's paginate object", async () => {
		await h.database.db
			.insert(userSettings)
			.values({ userId: h.users.get("alice")?.id ?? 0, values: { page_size: 1 } });
		const first = await json(await h.as("alice", "/api/channel/?filter=unsubscribed&page=1"));
		expect((first.data as unknown[]).length).toBe(1);
		expect(first.paginate).toEqual({
			page_size: 1,
			page_from: 0,
			prev_pages: null,
			current_page: 1,
			max_hits: false,
			params: "filter=unsubscribed",
			last_page: 2,
			next_pages: [],
			total_hits: 2,
		});
		const second = await json(await h.as("alice", "/api/channel/?page=2"));
		expect((second.data as Record<string, unknown>[]).map((item) => item.channel_id)).toEqual([CH_B]);
		expect(second.paginate).toMatchObject({ page_from: 1, prev_pages: [], current_page: 2, last_page: 0 });
		const beyond = await h.as("alice", "/api/channel/?page=10001");
		expect(beyond.status).toBe(400);
		expect(await beyond.json()).toEqual(["Page exceeds the 10000-result window."]);
	});

	it("validates the list query like DRF", async () => {
		const response = await h.as("alice", "/api/channel/?filter=all&followed=maybe&page=x");
		expect(response.status).toBe(400);
		expect(await response.text()).toBe(
			JSON.stringify({
				filter: ['"all" is not a valid choice.'],
				followed: ["Must be a valid boolean."],
				page: ["A valid integer is required."],
			}),
		);
		// An empty optional value counts as missing.
		expect((await h.as("alice", "/api/channel/?filter=&followed=")).status).toBe(200);
	});

	it("finds a channel by ID or channel URL and refuses other input", async () => {
		const byId = await h.as("alice", `/api/channel/search/?q=${CH_A}`);
		expect((await json(byId)).channel_id).toBe(CH_A);
		const byUrl = await h.as(
			"alice",
			`/api/channel/search/?q=${encodeURIComponent(`https://www.youtube.com/channel/${CH_B}/videos`)}`,
		);
		expect((await json(byUrl)).channel_followed).toBe(false);
		const video = await h.as("alice", `/api/channel/search/?q=${VID_A}`);
		expect(video.status).toBe(400);
		expect(await video.json()).toEqual({ error: "expected channel data" });
		for (const q of [CH_Z, "nonsense", "@handle", "https://example.com/channel/x"]) {
			const response = await h.as("alice", `/api/channel/search/?q=${encodeURIComponent(q)}`);
			expect(response.status, q).toBe(404);
			expect(await response.json()).toEqual({ error: `channel not found: ${q}` });
		}
		expect(await json(await h.as("alice", "/api/channel/search/"))).toEqual({ q: ["This field is required."] });
		expect(await json(await h.as("alice", "/api/channel/search/?q=%20"))).toEqual({
			q: ["This field may not be blank."],
		});
	});

	it("sums a channel's videos", async () => {
		await h.database.db.insert(video).values({
			id: "ccccccccccc",
			channelId: CH_A,
			title: "Second",
			lastRefresh: 0,
			videoType: "shorts",
			active: true,
			duration: 350.5,
			mediaUrl: "",
			mediaSize: 12278,
			tags: [],
			metadata: {},
			podcast: false,
		});
		expect(await json(await h.as("alice", `/api/channel/${CH_A}/aggs/`))).toEqual({
			total_items: { value: 2 },
			total_size: { value: 12288 },
			total_duration: { value: 450, value_str: "7m 30s" },
		});
	});

	it("leaves podcasts out of the video tabs while detection is on", async () => {
		await h.database.db.update(video).set({ podcast: true }).where(eq(video.id, VID_A));
		const nav = async () => json(await h.as("alice", `/api/channel/${CH_A}/nav/`));
		expect(await nav()).toMatchObject({ has_videos: true, has_podcasts: false });
		// The first nav created the settings row with the defaults, as AppConfig does.
		await h.database.db
			.update(appSettings)
			.set({ sections: { subscriptions: { podcast_detection: true } } })
			.where(eq(appSettings.id, 1));
		expect(await nav()).toMatchObject({ has_videos: false, has_podcasts: true });
	});

	it("gives an upload type that is off no tab, by the channel's override before the setting", async () => {
		await h.database.db.insert(video).values({
			id: "ccccccccccc",
			channelId: CH_A,
			title: "Short",
			lastRefresh: 0,
			videoType: "shorts",
			active: true,
			duration: 30,
			mediaUrl: "",
			mediaSize: 1,
			tags: [],
			metadata: {},
			podcast: false,
		});
		const nav = async () => json(await h.as("alice", `/api/channel/${CH_A}/nav/`));
		const override = (overrides: Record<string, unknown>) =>
			h.database.db.update(channel).set({ overrides }).where(eq(channel.id, CH_A));
		const setting = (subscriptions: Record<string, unknown>) =>
			h.database.db.update(appSettings).set({ sections: { subscriptions } }).where(eq(appSettings.id, 1));
		expect(await nav()).toMatchObject({ videos_on: true, has_videos: true, has_shorts: true });
		await setting({ channel_size: 50, shorts_channel_size: 0, live_channel_size: 0 });
		expect(await nav()).toMatchObject({ videos_on: true, has_videos: true, has_shorts: false });
		await override({ subscriptions_shorts_channel_size: 10, subscriptions_channel_size: 0 });
		expect(await nav()).toMatchObject({ videos_on: false, has_videos: false, has_shorts: true });
		await setting({ channel_size: 0, shorts_channel_size: 5, live_channel_size: 0 });
		await override({ subscriptions_shorts_channel_size: 0, subscriptions_channel_size: null });
		expect(await nav()).toMatchObject({ videos_on: false, has_videos: false, has_shorts: false });
	});

	it("deletes a channel with its media folder, playlists, videos and download queue rows", async () => {
		const alice = h.users.get("alice")?.id ?? 0;
		await h.database.db.insert(videoWatch).values({ userId: alice, videoId: VID_A, watchedAt: 0 });
		await h.database.db.insert(download).values({
			id: "aaaaaaaaaai",
			channelId: CH_A,
			title: "",
			status: "ignore",
			videoType: "videos",
			timestamp: 0,
			metadata: { ignore_reason: "rolling_window" },
		});
		const queue = runtimeQueue(h.database, PENDING_QUEUE);
		await queue.addList([`${VID_A.slice(0, 10)}x`, `${VID_B.slice(0, 10)}x`]);
		const response = await h.as("boss", `/api/channel/${CH_A}/`, { method: "DELETE" });
		expect(response.status).toBe(204);
		expect(await response.text()).toBe("");
		expect(await readdir(join(h.mediaDir, "channels"))).toEqual([CH_B]);
		const { db } = h.database;
		expect(await db.$count(channel, eq(channel.id, CH_A))).toBe(0);
		expect(await db.$count(video, eq(video.channelId, CH_A))).toBe(0);
		expect(await db.$count(videoWatch)).toBe(0);
		expect(await db.$count(subtitleFragment, eq(subtitleFragment.videoId, VID_A))).toBe(0);
		expect(await db.$count(channelFollow, eq(channelFollow.channelId, CH_A))).toBe(0);
		expect(await db.$count(playlist, eq(playlist.id, PL_A))).toBe(0);
		// Other owners' playlists keep their entries. Unlike Django, the channel's queue rows go too, pending and
		// ignored, with their place in the pending queue; other channels' rows stay.
		expect(await db.$count(playlistEntry, eq(playlistEntry.playlistId, PL_MIX))).toBe(2);
		expect(await db.$count(download, eq(download.channelId, CH_A))).toBe(0);
		expect(await db.$count(download, eq(download.channelId, CH_B))).toBe(1);
		expect(await queue.getAll()).toEqual([`${VID_B.slice(0, 10)}x`]);

		const again = await h.as("boss", `/api/channel/${CH_A}/`, { method: "DELETE" });
		expect(again.status).toBe(404);
		expect(await again.json()).toEqual({ error: "channel not found" });
		expect((await h.as("boss", `/api/channel/${CH_A}/`)).status).toBe(404);
	});

	it.each(["series", "films"])("removes the entire stored item folder under %s", async (folder) => {
		const item = join(h.mediaDir, folder, CH_A);
		await mkdir(item, { recursive: true });
		await mkdir(join(h.mediaDir, folder, CH_B));
		await writeFile(join(h.mediaDir, "undefined"), "keep");
		for (const file of [`${VID_A}.mp4`, "unindexed.mp4", "stray.en.vtt"]) await writeFile(join(item, file), file);
		await h.database.db
			.update(video)
			.set({
				mediaUrl: `${folder}/${CH_A}/${VID_A}.mp4`,
				metadata: { subtitles: [{ lang: "en" }] },
			})
			.where(eq(video.id, VID_A));
		expect((await h.as("boss", `/api/channel/${CH_A}/`, { method: "DELETE" })).status).toBe(204);
		expect(await readdir(join(h.mediaDir, folder))).toEqual([CH_B]);
		expect(await readdir(join(h.mediaDir, "channels", CH_A))).toContain(`${VID_A}.mp4`);
		expect(await readdir(h.mediaDir)).toContain("undefined");
	});

	it("uses the owner kind without rows and refuses a linked kind folder", async () => {
		const { db } = h.database;
		await db.delete(video).where(eq(video.channelId, CH_A));
		await db.update(channel).set({ kind: "series" }).where(eq(channel.id, CH_A));
		const series = join(h.mediaDir, "series");
		await symlink(join(h.mediaDir, "channels"), series, "dir");
		await expect(deleteChannel(h.database, h.mediaDir, CH_A)).rejects.toThrow("invalid kind folder");
		await rm(series);
		await mkdir(join(series, CH_A), { recursive: true });
		await writeFile(join(series, CH_A, "unindexed.mp4"), "leftover");
		expect(await deleteChannel(h.database, h.mediaDir, CH_A)).toBe(true);
		expect(await readdir(series)).toEqual([]);
		expect(await readdir(join(h.mediaDir, "channels", CH_A))).toContain(`${VID_A}.mp4`);
	});

	it("refuses a season folder outside the assigned show", async () => {
		const { db } = h.database;
		await db.update(channel).set({ kind: "series", showFolder: "Assigned" }).where(eq(channel.id, CH_A));
		await db.update(video).set({ mediaUrl: "series/Wrong/Season 01/File.mp4" }).where(eq(video.id, VID_A));
		expect((await h.as("boss", `/api/channel/${CH_A}/`, { method: "DELETE" })).status).toBe(409);
	});

	it("refuses paths outside the owner's folder before removing anything", async () => {
		for (const mediaUrl of [
			"series/Wrong/Season 01/File.mp4",
			"films/Wrong/Wrong.mp4",
			"file.mp4",
			"channels/file.mp4",
			`channels/${CH_B}/file.mp4`,
			`../${CH_A}/file.mp4`,
		]) {
			await h.database.db.update(video).set({ mediaUrl }).where(eq(video.id, VID_A));
			const response = await h.as("boss", `/api/channel/${CH_A}/`, { method: "DELETE" });
			expect(response.status).toBe(409);
			expect(await response.json()).toMatchObject({ error: expect.stringContaining("invalid or inconsistent") });
			expect((await readdir(join(h.mediaDir, "channels"))).sort()).toEqual([CH_A, CH_B]);
		}
	});

	it("deletes a channel whose media folder is missing", async () => {
		await rm(join(h.mediaDir, "channels", CH_B), { recursive: true });
		expect((await h.as("boss", `/api/channel/${CH_B}/`, { method: "DELETE" })).status).toBe(204);
	});

	it("answers DRF's 405 for a method the route lacks, after authentication", async () => {
		const response = await h.as("alice", `/api/channel/${CH_A}/follow/`);
		expect(response.status).toBe(405);
		expect(response.headers.get("allow")).toBe("POST, DELETE, OPTIONS");
		expect(await response.json()).toEqual({ detail: 'Method "GET" not allowed.' });
		expect((await h.as(null, `/api/channel/${CH_A}/follow/`)).status).toBe(403);
		expect((await h.as("alice", "/api/channel/search/", { method: "POST" })).status).toBe(405);
		expect((await h.as("alice", `/api/channel/${CH_A}/nav/`, { method: "HEAD" })).status).toBe(200);
	});

	it("leaves the paths Django resolves before the channel detail to their routes", async () => {
		for (const path of ["/api/channel/subscribe-all/", "/api/channel/request/"]) {
			expect((await h.as("boss", path)).status, path).toBe(404);
			expect((await h.as("boss", path, { method: "DELETE" })).status, path).toBe(404);
		}
		expect(await h.database.db.$count(channel)).toBe(2);
	});
});
