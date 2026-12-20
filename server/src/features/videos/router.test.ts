import { mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { and, eq, sql } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../../app.ts";
import type { Database } from "../../shared/db/client.ts";
import { createMigratedPgliteDatabase } from "../../shared/db/pglite.ts";
import {
	appSettings,
	channel,
	channelFollow,
	playlist,
	playlistEntry,
	runtimeValue,
	subtitleFragment,
	video,
	videoWatch,
} from "../../shared/db/schema/index.ts";
import type { Authenticate } from "../../shared/middleware/auth.ts";
import { getMessage } from "../../shared/runtime/messages.ts";
import { insertAccount } from "../auth/accounts.ts";
import { applyStartupDefaults } from "../settings/index.ts";
import { indexVideo, searchSubtitles, searchVideos } from "./index.ts";
import { createSponsorBlockLookup } from "./sponsorblock.ts";

// Ported from django:video/tests/ (test_user_watched.py, test_public_postgres_contracts.py,
// test_sponsorblock.py) and the video cases of django:channel/tests/test_follows.py.

const CH_A = `UC${"a".repeat(22)}`;
const CH_B = `UC${"b".repeat(22)}`;
const VID_A = "aaaaaaaaaaa";
const VID_A2 = "ccccccccccc";
const VID_B = "bbbbbbbbbbb";
const PL_A = `PL${"a".repeat(16)}`;
const PL_B = `PL${"b".repeat(16)}`;
const PL_CUSTOM = `playlist_${"c".repeat(8)}`;

type Upstream = { calls: URL[]; respond: (url: URL) => Response | Promise<Response> };

type Harness = {
	database: Database;
	mediaDir: string;
	upstream: Upstream;
	users: Map<string, { id: number; isAdmin: boolean }>;
	addUser(name: string, options?: { admin?: boolean; follows?: string[] }): Promise<number>;
	as(name: string | null, path: string, init?: RequestInit): Promise<Response>;
	post(name: string, path: string, body: unknown): Promise<Response>;
	setSettings(downloads: Record<string, unknown>, subscriptions?: Record<string, unknown>): Promise<void>;
};

const SEGMENT = { category: "sponsor", segment: [10, 20], locked: 0 };

async function createHarness(): Promise<Harness> {
	const database = await createMigratedPgliteDatabase();
	await applyStartupDefaults(database);
	const mediaDir = await mkdtemp(join(tmpdir(), "videos-media-"));
	const users = new Map<string, { id: number; isAdmin: boolean }>();
	const authenticate: Authenticate = async (c) => {
		const name = c.req.header("x-user");
		const user = name === undefined ? undefined : users.get(name);
		return user ? { userId: user.id, isAdmin: user.isAdmin } : { failure: "missing" };
	};
	const upstream: Upstream = { calls: [], respond: () => Response.json([SEGMENT]) };
	const fakeFetch = (async (input: URL) => {
		upstream.calls.push(input);
		return upstream.respond(input);
	}) as unknown as typeof fetch;
	const app = createApp({
		build: { version: "local", revision: "unknown" },
		start: "s1",
		authenticate,
		channels: { database, mediaDir },
		videos: { database, mediaDir, sponsorBlock: createSponsorBlockLookup({ version: "local", fetch: fakeFetch }) },
	});
	const { db } = database;
	for (const [id, name] of [
		[CH_A, "Alpha"],
		[CH_B, "Bravo"],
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
	}
	for (const [id, channelId, title, published] of [
		[VID_A, CH_A, "Alpha mango", "2025-01-02T00:00:00Z"],
		[VID_A2, CH_A, "Alpha mango two", "2025-01-01T00:00:00.5Z"],
		[VID_B, CH_B, "Bravo mango", "2025-01-03T00:00:00Z"],
	] as const) {
		await db.insert(video).values({
			id,
			channelId,
			title,
			published: new Date(published),
			lastRefresh: 0,
			videoType: "videos",
			active: true,
			duration: 100,
			mediaUrl: `channels/${channelId}/${id}.mp4`,
			mediaSize: 10,
			tags: [],
			metadata: {
				streams: [{ bitrate: 1, codec: "h264", height: id === VID_A ? 720 : 1080, index: 0, type: "video", width: 1 }],
				subtitles: [
					{
						ext: "vtt",
						lang: "en",
						media_url: `channels/${channelId}/${id}.en.vtt`,
						name: "English",
						source: "user",
						url: null,
					},
				],
			},
			podcast: false,
		});
		await db.insert(subtitleFragment).values({
			videoId: id,
			language: "en",
			source: "user",
			position: 0,
			start: 1.5,
			end: 3,
			text: `${title} <secret>`,
			metadata: {},
		});
		await mkdir(join(mediaDir, "channels", channelId), { recursive: true });
		await writeFile(join(mediaDir, "channels", channelId, `${id}.mp4`), "video");
		await writeFile(join(mediaDir, "channels", channelId, `${id}.en.vtt`), "WEBVTT");
	}
	for (const [id, owner, type, entries] of [
		[PL_A, CH_A, "regular", [VID_A, VID_A2]],
		[PL_B, CH_B, "regular", [VID_B, VID_A]],
		[PL_CUSTOM, "", "custom", [VID_A, VID_B]],
	] as const) {
		await db.insert(playlist).values({
			id,
			name: `List ${id}`,
			channelId: owner,
			channelName: owner ? "Owner" : "",
			active: true,
			subscribed: false,
			sortOrder: "top",
			playlistType: type,
			lastRefresh: 0,
			metadata: {},
		});
		for (const [position, videoId] of entries.entries()) {
			await db.insert(playlistEntry).values({ playlistId: id, videoId, position, title: videoId, uploader: "Up" });
		}
	}
	async function addUser(name: string, { admin = false, follows = [] as string[] } = {}) {
		const id = await insertAccount(db, { username: name, passwordHash: null, isStaff: admin, isSuperuser: admin });
		users.set(name, { id, isAdmin: admin });
		for (const channelId of follows)
			await db.insert(channelFollow).values({ userId: id, channelId, createdAt: new Date() });
		return id;
	}
	const as = async (name: string | null, path: string, init: RequestInit = {}) =>
		app.request(path, { ...init, headers: { ...(name === null ? {} : { "x-user": name }), ...init.headers } });
	return {
		database,
		mediaDir,
		upstream,
		users,
		addUser,
		as,
		post: (name, path, body) =>
			as(name, path, { method: "POST", body: JSON.stringify(body), headers: { "Content-Type": "application/json" } }),
		async setSettings(downloads, subscriptions) {
			const [row] = await db.select().from(appSettings);
			const sections = { ...(row?.sections as Record<string, Record<string, unknown>>) };
			sections.downloads = { ...sections.downloads, ...downloads };
			if (subscriptions) sections.subscriptions = { ...sections.subscriptions, ...subscriptions };
			await db.update(appSettings).set({ sections });
		},
	};
}

type Json = Record<string, unknown>;
const body = async (response: Response) => (await response.json()) as Json;
async function listed(response: Response): Promise<Set<unknown>> {
	expect(response.status).toBe(200);
	return new Set(((await body(response)).data as Json[]).map((item) => item.youtube_id));
}

let h: Harness;

beforeEach(async () => {
	h = await createHarness();
	await h.addUser("alice", { follows: [CH_A] });
	await h.addUser("bob", { follows: [CH_A] });
	await h.addUser("carol", { follows: [CH_B] });
	await h.addUser("boss", { admin: true, follows: [CH_A] });
});

afterEach(async () => {
	await h.database.close();
	await rm(h.mediaDir, { recursive: true, force: true });
});

async function runtimeKeys(fragment: string): Promise<string[]> {
	const rows = await h.database.db.select({ key: runtimeValue.key }).from(runtimeValue);
	return rows.map((row) => row.key).filter((key) => key.includes(fragment));
}

async function watchedIds(name: string): Promise<Set<string>> {
	const id = h.users.get(name)?.id ?? -1;
	const rows = await h.database.db.select().from(videoWatch).where(eq(videoWatch.userId, id));
	return new Set(rows.map((row) => row.videoId));
}

async function mark(name: string, target: string, value = true) {
	const response = await h.post(name, "/api/watched/", { id: target, is_watched: value });
	expect(response.status).toBe(200);
	expect(await response.json()).toEqual({ id: target, is_watched: value });
}

async function player(name: string, videoId: string): Promise<Json> {
	return (await body(await h.as(name, `/api/video/${videoId}/`))).player as Json;
}

describe("watched state per account", () => {
	it("keeps video state independent", async () => {
		await mark("alice", VID_A);
		expect(await watchedIds("alice")).toEqual(new Set([VID_A]));
		expect(await watchedIds("bob")).toEqual(new Set());
		const mine = await player("alice", VID_A);
		expect(mine.watched).toBe(true);
		expect(mine).toHaveProperty("watched_date");
		const other = await player("bob", VID_A);
		expect(other.watched).toBe(false);
		expect(other).not.toHaveProperty("watched_date");
		await mark("bob", VID_A);
		await mark("alice", VID_A, false);
		expect(await watchedIds("alice")).toEqual(new Set());
		expect(await watchedIds("bob")).toEqual(new Set([VID_A]));
	});

	it("marks channels and playlists per account", async () => {
		await mark("alice", CH_A);
		expect(await watchedIds("alice")).toEqual(new Set([VID_A, VID_A2]));
		expect(await watchedIds("bob")).toEqual(new Set());
		await mark("bob", PL_A);
		expect(await watchedIds("bob")).toEqual(new Set([VID_A, VID_A2]));
		await mark("alice", PL_A, false);
		expect(await watchedIds("alice")).toEqual(new Set());
		expect(await watchedIds("bob")).toEqual(new Set([VID_A, VID_A2]));
		// repeating a bulk mark keeps one row per video
		await mark("bob", CH_A);
		expect(await h.database.db.$count(videoWatch, eq(videoWatch.userId, h.users.get("bob")?.id ?? -1))).toBe(2);
	});

	it("filters lists by the caller's own watched state", async () => {
		await mark("alice", VID_A);
		expect(await listed(await h.as("alice", "/api/video/?watch=watched"))).toEqual(new Set([VID_A]));
		expect(await listed(await h.as("alice", "/api/video/?watch=unwatched"))).toEqual(new Set([VID_A2]));
		expect(await listed(await h.as("bob", "/api/video/?watch=watched"))).toEqual(new Set());
		expect(await listed(await h.as("bob", "/api/video/?watch=unwatched"))).toEqual(new Set([VID_A, VID_A2]));
		const rows = (await body(await h.as("bob", "/api/video/"))).data as Json[];
		expect(rows.map((row) => (row.player as Json).watched)).toEqual([false, false]);
	});

	it("marks only the current account when progress completes", async () => {
		const done = await h.post("alice", `/api/video/${VID_A}/progress/`, { position: 99 });
		expect(done.status).toBe(200);
		expect((await body(done)).watched).toBe(true);
		expect(await watchedIds("alice")).toEqual(new Set([VID_A]));
		expect(await watchedIds("bob")).toEqual(new Set());
		const early = await h.post("bob", `/api/video/${VID_A}/progress/`, { position: 10 });
		expect((await body(early)).watched).toBe(false);
	});

	it("never deletes videos", async () => {
		for (const name of ["alice", "bob"]) await mark(name, CH_A);
		expect(await h.database.db.$count(video)).toBe(3);
	});

	it("answers unknown or malformed IDs with 400", async () => {
		for (const target of ["zzzzzzzzzzz", "zz"]) {
			const response = await h.post("alice", "/api/watched/", { id: target, is_watched: true });
			expect(response.status).toBe(400);
			expect(await body(response)).toHaveProperty("error");
		}
		expect(await watchedIds("alice")).toEqual(new Set());
	});

	it("validates the body like DRF", async () => {
		const missing = await h.post("alice", "/api/watched/", { id: VID_A });
		expect(await missing.json()).toEqual({ is_watched: ["This field is required."] });
		const bad = await h.post("alice", "/api/watched/", { id: " ", is_watched: "maybe" });
		expect(await bad.json()).toEqual({
			id: ["This field may not be blank."],
			is_watched: ["Must be a valid boolean."],
		});
		const list = await h.post("alice", "/api/watched/", []);
		expect(await list.json()).toEqual({ non_field_errors: ["Invalid data. Expected a dictionary, but got list."] });
		expect((await h.as(null, "/api/watched/", { method: "POST" })).status).toBe(403);
		expect((await h.as("alice", "/api/watched/")).status).toBe(405);
	});
});

describe("playback progress", () => {
	it("limits the mixed Library type filter to channel videos", async () => {
		const { db } = h.database;
		const series = `UC${"s".repeat(22)}`;
		const [owner] = await db.select().from(channel).where(eq(channel.id, CH_A));
		if (!owner) throw new Error("Missing test channel");
		await db.insert(channel).values({ ...owner, id: series, kind: "series" });
		await db.update(channel).set({ kind: "films" }).where(eq(channel.id, CH_B));
		await db.update(video).set({ channelId: series, videoType: "streams" }).where(eq(video.id, VID_A2));
		await db.update(video).set({ videoType: "shorts" }).where(eq(video.id, VID_B));
		await h.addUser("viewer", { follows: [CH_A, series] });
		const list = (query: string) => h.as("viewer", `/api/video/?${query}`).then(listed);
		expect(await list("type=videos")).toEqual(new Set([VID_A]));
		expect(await list("type=videos&type_scope=channel")).toEqual(new Set([VID_A, VID_A2, VID_B]));
		expect(await list("type=none&type_scope=channel")).toEqual(new Set([VID_A2, VID_B]));
	});

	it("includes unfollowed films in fresh arrivals and only the viewer's started films in Continue", async () => {
		await h.database.db.update(channel).set({ kind: "films" }).where(eq(channel.id, CH_B));
		await h.database.db.update(video).set({ downloadedAt: new Date() }).where(eq(video.id, VID_B));
		expect(await listed(await h.as("alice", "/api/video/?sort=downloaded&order=desc&type=videos"))).toContain(VID_B);
		await h.post("alice", `/api/video/${VID_B}/progress/`, { position: 12 });
		expect(await listed(await h.as("alice", "/api/video/?watch=continue"))).toEqual(new Set([VID_B]));
		expect(await listed(await h.as("bob", "/api/video/?watch=continue"))).toEqual(new Set());
	});

	it("filters not started, in progress and finished separately per user", async () => {
		const get = (name: string, status: string) => h.as(name, `/api/video/?status=${status}`).then(listed);
		await h.post("alice", `/api/video/${VID_A}/progress/`, { position: 12 });
		expect(await get("alice", "progress")).toEqual(new Set([VID_A]));
		expect(await get("bob", "progress")).toEqual(new Set());
		expect(await get("alice", "new")).toEqual(new Set([VID_A2]));
		expect(await get("alice", "progress,finished")).toEqual(new Set([VID_A]));
		expect(await get("alice", "new,finished")).toEqual(new Set([VID_A2]));
		expect(await get("alice", "none")).toEqual(new Set());
		expect(await listed(await h.as("alice", "/api/video/?type=videos,shorts"))).toEqual(new Set([VID_A, VID_A2]));
		await mark("alice", VID_A);
		expect(await get("alice", "finished")).toEqual(new Set([VID_A]));
		expect(await get("alice", "progress")).toEqual(new Set());
	});
	it("orders unfinished videos by the latest playback update before pagination", async () => {
		const play = (id: string, position: number) => h.post("alice", `/api/video/${id}/progress/`, { position });
		const row = async () => [...(await listed(await h.as("alice", "/api/video/?watch=continue")))];
		await play(VID_A, 50);
		await play(VID_A2, 10);
		expect(await row()).toEqual([VID_A2, VID_A]);
		await play(VID_A, 20);
		expect(await row()).toEqual([VID_A, VID_A2]);
		await mark("alice", VID_A);
		expect(await row()).toEqual([VID_A2]);
	});
	it("persists the position in the runtime store", async () => {
		const response = await h.post("boss", `/api/video/${VID_A}/progress/`, { position: 25 });
		expect(response.status).toBe(200);
		expect(await response.json()).toEqual({ watched: false, duration: 100, duration_str: "1m 40s", position: 25 });
		const id = h.users.get("boss")?.id;
		expect((await getMessage(h.database, `${id}:progress:${VID_A}`)).position).toBe(25);
		const detail = await player("boss", VID_A);
		expect(detail).toMatchObject({ progress: 25, position: 25 });
		expect(await listed(await h.as("boss", "/api/video/?watch=continue"))).toEqual(new Set([VID_A]));
		expect((await h.as("boss", `/api/video/${VID_A}/progress/`, { method: "DELETE" })).status).toBe(204);
		expect(await runtimeKeys(":progress:")).toEqual([]);
	});

	it("validates the position and the video", async () => {
		const bad = await h.post("alice", `/api/video/${VID_A}/progress/`, { position: "x" });
		expect(bad.status).toBe(400);
		expect(await bad.json()).toEqual({ position: ["A valid number is required."] });
		const missing = await h.post("alice", "/api/video/zzzzzzzzzzz/progress/", { position: 5 });
		expect(missing.status).toBe(404);
		expect(await missing.json()).toEqual({ error: "video not found" });
	});

	it("stores no position up to 5 seconds", async () => {
		await h.post("alice", `/api/video/${VID_A}/progress/`, { position: 5 });
		expect(await runtimeKeys(":progress:")).toEqual([]);
	});
});

describe("video list", () => {
	it("counts and pages every matching video in the full library without changing legacy pagination", async () => {
		await h.database.db.execute(sql`
     INSERT INTO video (id,title,published,last_refresh,video_type,active,duration,media_url,media_size,tags,metadata,channel_id,podcast)
     SELECT 'i'||lpad(n::text,10,'0'),'Sample','2025-01-03',0,'videos',true,1,'sample.mp4',1,'[]','{"streams":[]}',${CH_A},false
     FROM generate_series(1,10000) AS n
    `);
		expect((await body(await h.as("boss", "/api/video/"))).paginate).toMatchObject({
			total_hits: 10000,
			max_hits: true,
		});
		expect((await h.as("boss", "/api/video/?page=101")).status).toBe(400);
		const last = await body(await h.as("boss", "/api/video/?pagination=full&page=101"));
		expect(last.paginate).toMatchObject({ total_hits: 10002, max_hits: false, current_page: 101, last_page: 0 });
		expect((last.data as Json[]).map((item) => item.youtube_id)).toEqual([VID_A, VID_A2]);
		expect((await body(await h.as("boss", "/api/video/?pagination=full&height=720"))).paginate).toMatchObject({
			total_hits: 1,
		});
	}, 30000);

	for (const sort of ["published", "downloaded", "duration", "mediasize", "width", "height"]) {
		it(`accepts sort=${sort}`, async () => {
			const response = await h.as("boss", `/api/video/?sort=${sort}&order=asc`);
			expect(response.status).toBe(200);
			expect((await body(response)).data).toHaveLength(2);
		});
	}

	it("orders by published, newest first, by default and sorts by stream height", async () => {
		const data = (await body(await h.as("boss", "/api/video/"))).data as Json[];
		expect(data.map((item) => item.youtube_id)).toEqual([VID_A, VID_A2]);
		expect(data[1]?.published).toBe("2025-01-01T00:00:00.500000+00:00");
		const height = (await body(await h.as("boss", "/api/video/?sort=height&order=desc"))).data as Json[];
		expect(height.map((item) => item.youtube_id)).toEqual([VID_A2, VID_A]);
		expect(await listed(await h.as("boss", "/api/video/?height=720"))).toEqual(new Set([VID_A]));
	});

	it("rejects invalid parameters like DRF", async () => {
		const bad = await h.as("boss", "/api/video/?sort=nonsense&page=x&watch=no");
		expect(bad.status).toBe(400);
		expect(await bad.json()).toEqual({
			watch: ['"no" is not a valid choice.'],
			sort: ['"nonsense" is not a valid choice.'],
			page: ["A valid integer is required."],
		});
		const podcasts = await h.as("boss", "/api/video/?type=podcasts");
		expect(podcasts.status).toBe(400);
		expect(await podcasts.json()).toEqual({ type: ['"podcasts" is not a valid choice.'] });
		expect((await h.as(null, "/api/video/")).status).toBe(403);
	});

	it("filters podcasts while podcast detection is on", async () => {
		await h.database.db.update(video).set({ podcast: true }).where(eq(video.id, VID_A));
		await h.setSettings({}, { podcast_detection: true });
		expect(await listed(await h.as("boss", "/api/video/?type=podcasts"))).toEqual(new Set([VID_A]));
		expect(await listed(await h.as("boss", "/api/video/?type=videos"))).toEqual(new Set([VID_A2]));
		const channel = (types: string) => h.as("boss", `/api/video/?channel=${CH_A}&type=${types}`).then(listed);
		await h.database.db.update(video).set({ videoType: "shorts" }).where(eq(video.id, VID_A2));
		expect(await channel("videos,streams")).toEqual(new Set());
		expect(await channel("videos,streams,shorts")).toEqual(new Set([VID_A2]));
	});

	it("keeps lists of different follows disjoint", async () => {
		expect(await listed(await h.as("alice", "/api/video/"))).toEqual(new Set([VID_A, VID_A2]));
		expect(await listed(await h.as("carol", "/api/video/"))).toEqual(new Set([VID_B]));
	});

	it("sorts a playlist view without changing its saved order", async () => {
		const ids = async (query: string) =>
			((await body(await h.as("alice", `/api/video/?playlist=${PL_B}${query}`))).data as Json[]).map(
				(row) => row.youtube_id,
			);
		expect(await ids("&playlist_sort=title&order=asc")).toEqual([VID_A, VID_B]);
		expect(await ids("&playlist_sort=published&order=asc")).toEqual([VID_A, VID_B]);
		expect(await ids("")).toEqual([VID_B, VID_A]);
	});
	it("lists a channel or playlist outside the library, in playlist order", async () => {
		expect(await listed(await h.as("alice", `/api/video/?channel=${CH_B}`))).toEqual(new Set([VID_B]));
		const data = (await body(await h.as("alice", `/api/video/?playlist=${PL_B}&sort=published`))).data as Json[];
		expect(data.map((item) => item.youtube_id)).toEqual([VID_B, VID_A]);
		expect(await listed(await h.as("alice", "/api/video/?playlist=unknown"))).toEqual(new Set());
	});

	it("follows the library when follows change", async () => {
		const nobody = await h.addUser("nobody");
		expect(await listed(await h.as("nobody", "/api/video/"))).toEqual(new Set());
		await h.database.db.insert(channelFollow).values({ userId: nobody, channelId: CH_B, createdAt: new Date() });
		expect(await listed(await h.as("nobody", "/api/video/"))).toEqual(new Set([VID_B]));
	});
});

describe("video detail, nav and similar", () => {
	it("shows every playlist and the caller's channel follow state", async () => {
		const mine = await body(await h.as("alice", `/api/video/${VID_A}/`));
		expect(mine.playlist).toEqual([PL_A, PL_CUSTOM, PL_B]);
		expect((mine.channel as Json).channel_followed).toBe(true);
		expect(mine.media_url).toBe(`/media/stream/${CH_A}/${VID_A}.mp4`);
		expect(mine.subtitles).toEqual([
			{
				ext: "vtt",
				lang: "en",
				media_url: `/media/subtitle/${CH_A}/${VID_A}.en.vtt`,
				name: "English",
				source: "user",
				url: null,
			},
		]);
		const theirs = await body(await h.as("alice", `/api/video/${VID_B}/`));
		expect((theirs.channel as Json).channel_followed).toBe(false);
	});

	it("builds the playlist navigation of downloaded entries", async () => {
		const nav = (await (await h.as("alice", `/api/video/${VID_A}/nav/`)).json()) as Json[];
		expect(nav.map((item) => (item.playlist_meta as Json).playlist_id)).toEqual([PL_A, PL_CUSTOM, PL_B]);
		expect(nav[0]).toEqual({
			playlist_meta: { current_idx: 0, playlist_id: PL_A, playlist_name: `List ${PL_A}`, playlist_channel: "Owner" },
			playlist_previous: null,
			playlist_next: {
				youtube_id: VID_A2,
				title: VID_A2,
				uploader: "Up",
				idx: 1,
				downloaded: true,
				vid_thumb: `/media/thumb/video/${VID_A2}.jpg`,
			},
		});
	});

	it("finds similar titles in any channel", async () => {
		const similar = (await (await h.as("alice", `/api/video/${VID_A}/similar/`)).json()) as Json[];
		expect(similar.map((item) => item.youtube_id)).toEqual([VID_A2, VID_B]);
	});

	for (const path of [`/api/video/${VID_B}/`, `/api/video/${VID_B}/nav/`, `/api/video/${VID_B}/similar/`]) {
		it(`opens ${path} outside the library but not anonymously`, async () => {
			expect((await h.as("alice", path)).status).toBe(200);
			expect((await h.as(null, path)).status).toBe(403);
		});
	}

	it("answers unknown IDs with 404", async () => {
		expect(await (await h.as("alice", "/api/video/zzzzzzzzzzz/")).json()).toEqual({ error: "video not found" });
		expect((await h.as("alice", "/api/video/zzzzzzzzzzz/nav/")).status).toBe(404);
		const similar = await h.as("alice", "/api/video/zzzzzzzzzzz/similar/");
		expect(similar.status).toBe(404);
		expect(await similar.json()).toEqual({ detail: "Not found." });
	});

	it("works on any indexed item for progress, similar and watched", async () => {
		expect((await h.post("alice", `/api/video/${VID_B}/progress/`, { position: 10 })).status).toBe(200);
		expect((await h.as("alice", `/api/video/${VID_B}/progress/`, { method: "DELETE" })).status).toBe(204);
		await mark("alice", VID_B);
		expect(await watchedIds("alice")).toEqual(new Set([VID_B]));
	});
});

describe("deleting a video", () => {
	it("is for admins only", async () => {
		const response = await h.as("alice", `/api/video/${VID_A}/`, { method: "DELETE" });
		expect(response.status).toBe(403);
		expect((await h.as("alice", `/api/video/${VID_A}/`, { method: "PUT" })).status).toBe(403);
		expect((await h.as("boss", `/api/video/${VID_A}/`, { method: "PUT" })).status).toBe(405);
	});

	it.each(["series", "films"])("deletes only the stored video and subtitle in %s", async (folder) => {
		const base = `${folder}/${CH_A}/${VID_A}`;
		await mkdir(join(h.mediaDir, folder, CH_A), { recursive: true });
		await writeFile(join(h.mediaDir, "undefined"), "keep");
		for (const ext of [".mp4", ".en.vtt"]) await writeFile(join(h.mediaDir, base + ext), "stored");
		await h.database.db
			.update(video)
			.set({
				mediaUrl: `${base}.mp4`,
				metadata: { subtitles: [{ media_url: `${base}.en.vtt` }, { lang: "de" }] },
			})
			.where(eq(video.id, VID_A));
		expect((await h.as("boss", `/api/video/${VID_A}/`, { method: "DELETE" })).status).toBe(204);
		for (const ext of [".mp4", ".en.vtt"]) {
			await expect(stat(join(h.mediaDir, base + ext))).rejects.toMatchObject({ code: "ENOENT" });
			await stat(join(h.mediaDir, "channels", CH_A, VID_A + ext));
		}
		await stat(join(h.mediaDir, "undefined"));
	});

	it("removes the row, its files, watches and fragments, and keeps playlists consistent", async () => {
		await mark("alice", VID_A);
		const response = await h.as("boss", `/api/video/${VID_A}/`, { method: "DELETE" });
		expect(response.status).toBe(204);
		const { db } = h.database;
		expect(await db.$count(video, eq(video.id, VID_A))).toBe(0);
		expect(await db.$count(videoWatch)).toBe(0);
		expect(await db.$count(subtitleFragment, eq(subtitleFragment.videoId, VID_A))).toBe(0);
		await expect(stat(join(h.mediaDir, "channels", CH_A, `${VID_A}.mp4`))).rejects.toThrow();
		await expect(stat(join(h.mediaDir, "channels", CH_A, `${VID_A}.en.vtt`))).rejects.toThrow();
		await stat(join(h.mediaDir, "channels", CH_A, `${VID_A2}.mp4`));
		// a regular playlist keeps the entry, a custom one drops it
		expect(
			await db.$count(playlistEntry, and(eq(playlistEntry.playlistId, PL_A), eq(playlistEntry.videoId, VID_A))),
		).toBe(1);
		const custom = await db.select().from(playlistEntry).where(eq(playlistEntry.playlistId, PL_CUSTOM));
		expect(custom.map((entry) => [entry.videoId, entry.position])).toEqual([[VID_B, 0]]);
		expect((await h.as("boss", `/api/video/${VID_A}/`)).status).toBe(404);
		expect((await h.as("boss", `/api/video/${VID_A}/`, { method: "DELETE" })).status).toBe(404);
	});
});

describe("sponsorblock", () => {
	const PATH = `/api/video/${VID_A}/sponsorblock/`;

	beforeEach(async () => {
		await h.setSettings({ integrate_sponsorblock: true });
	});

	it("projects safe segments and caches them", async () => {
		// 1e999 overflows to infinity in both Python's and JavaScript's JSON parser.
		h.upstream.respond = () =>
			new Response(
				JSON.stringify([
					{ ...SEGMENT, actionType: "none", UUID: "unneeded" },
					{ category: "intro", segment: [1, 2], actionType: "skip", locked: 0 },
					{ category: "sponsor", segment: [1e300, "INF"] },
					{ category: "sponsor", segment: [false, 4] },
					{ category: "sponsor", segment: [4, 3] },
					{ category: "sponsor", segment: ["0", 5] },
					{ category: [], segment: [0, 5] },
					null,
				]).replace('"INF"', "1e999"),
			);
		const result = await h.as("alice", PATH);
		expect(result.status).toBe(200);
		const expected = {
			has_unlocked: true,
			segments: [
				{ actionType: "skip", segment: [10, 20] },
				{ actionType: "none", segment: [1, 2] },
			],
		};
		expect(await result.json()).toEqual(expected);
		expect(await (await h.as("alice", PATH)).json()).toEqual(expected);
		expect(h.upstream.calls).toHaveLength(1);
		expect(h.upstream.calls[0]?.searchParams.get("videoID")).toBe(VID_A);
		const [row] = await h.database.db.select({ metadata: video.metadata }).from(video).where(eq(video.id, VID_A));
		expect(row?.metadata).not.toHaveProperty("sponsorblock");
	});

	for (const [global, override, enabled] of [
		[true, undefined, true],
		[false, undefined, false],
		[false, true, true],
		[true, false, false],
		[true, null, true],
		[false, null, false],
	] as const) {
		it(`uses the current settings (global ${global}, channel ${override})`, async () => {
			expect((await h.as("alice", PATH)).status).toBe(200);
			await h.setSettings({ integrate_sponsorblock: global });
			await h.database.db
				.update(channel)
				.set({ overrides: override === undefined ? {} : { integrate_sponsorblock: override } })
				.where(eq(channel.id, CH_A));
			expect((await h.as("alice", PATH)).status).toBe(enabled ? 200 : 204);
			expect(h.upstream.calls).toHaveLength(1);
		});
	}

	for (const failure of ["network", "invalid_json", "invalid_shape", "invalid_entries", "unavailable"]) {
		it(`answers 204 on ${failure} and retries`, async () => {
			h.upstream.respond = () => {
				if (failure === "network") throw new TypeError("fetch failed");
				if (failure === "invalid_json") return new Response("{");
				if (failure === "invalid_shape") return Response.json({ segment: [10, 20] });
				if (failure === "invalid_entries") return Response.json([null]);
				return new Response("", { status: 503 });
			};
			expect((await h.as("alice", PATH)).status).toBe(204);
			h.upstream.respond = () => Response.json([{ ...SEGMENT, locked: 1 }]);
			expect((await body(await h.as("alice", PATH))).has_unlocked).toBe(false);
			expect(h.upstream.calls).toHaveLength(2);
			expect(await runtimeKeys("sponsor")).toEqual([]);
		});
	}

	it("caches an upstream 404 as empty", async () => {
		h.upstream.respond = () => new Response("", { status: 404 });
		for (let i = 0; i < 2; i += 1) {
			expect(await (await h.as("alice", PATH)).json()).toEqual({ has_unlocked: false, segments: [] });
		}
		expect(h.upstream.calls).toHaveLength(1);
	});

	it("needs authentication and an archived video", async () => {
		expect((await h.as(null, PATH)).status).toBe(403);
		expect((await h.as("alice", "/api/video/unknown/sponsorblock/")).status).toBe(404);
		expect(h.upstream.calls).toHaveLength(0);
	});
});

describe("indexVideo and search reads", () => {
	it("stores a document without retired or per-account fields", async () => {
		await h.database.db
			.update(channel)
			.set({ metadata: { podcasts: { playlists: [{ video_ids: ["ddddddddddd"] }] } } })
			.where(eq(channel.id, CH_A));
		const row = await indexVideo(h.database, {
			youtube_id: "ddddddddddd",
			channel: { channel_id: CH_A },
			title: "Delta",
			published: "2025-02-03T04:05:06.123456",
			date_downloaded: 1767355200,
			player: { duration: 42, watched: true, watched_date: 1, view_count: 3, duration_str: "42s" },
			sponsorblock: { legacy: true },
			streams: [],
		});
		expect(row).toMatchObject({ podcast: true, duration: 42, videoType: "videos", mediaUrl: "" });
		expect(row.metadata).toEqual({ streams: [], player: { duration_str: "42s" } });
		const detail = await body(await h.as("alice", "/api/video/ddddddddddd/"));
		expect(detail.published).toBe("2025-02-03T04:05:06.123456+00:00");
		expect(detail.date_downloaded).toBe(1767355200);
	});

	it("ranks videos and highlights subtitle lines", async () => {
		const ranked = await searchVideos(h.database.db, { terms: VID_A });
		expect(ranked[0]).toEqual({ id: VID_A, score: 4 });
		const fragments = await searchSubtitles(h.database.db, { terms: "bravo" });
		expect(fragments).toHaveLength(1);
		expect(fragments[0]).toMatchObject({
			youtube_id: VID_B,
			subtitle_line: '<span class="settings-current">Bravo</span> mango &lt;secret&gt;',
			subtitle_start: "00:00:01.500",
			subtitle_end: "00:00:03.000",
			subtitle_fragment_id: `${VID_B}-en-0`,
		});
	});
});
