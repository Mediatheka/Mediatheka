import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { asc, eq, sql } from "drizzle-orm";
import { fromPglite, type PgBoss } from "pg-boss";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../../app.ts";
import type { PgliteDatabase } from "../../shared/db/pglite.ts";
import { createMigratedPgliteDatabase } from "../../shared/db/pglite.ts";
import {
	channel,
	channelFollow,
	playlist,
	playlistEntry,
	userSettings,
	video,
	videoWatch,
} from "../../shared/db/schema/index.ts";
import { createBoss, createTaskQueue, ensureQueues } from "../../shared/jobs/index.ts";
import { readTaskRun } from "../../shared/jobs/testing.ts";
import { ToolError } from "../../shared/media-tools/process.ts";
import type { Authenticate } from "../../shared/middleware/auth.ts";
import { setMessage } from "../../shared/runtime/messages.ts";
import { createStorage } from "../../shared/storage/index.ts";
import { insertAccount } from "../auth/accounts.ts";
import { videoThumbs } from "../downloads/thumbnails.ts";
import { TASK_JOBS } from "../tasks/index.ts";
import type { PlaylistArt } from "./index.ts";
import type { PlaylistList, PlaylistWire } from "./schema.ts";

// Ported from django:playlist/tests/ (API contracts, membership, query building) plus the view rules of
// django:playlist/views.py: the custom playlist edits, subscribing, sort order, deleting and the library scope.

const CH_A = `UC${"a".repeat(22)}`;
const CH_B = `UC${"b".repeat(22)}`;
const OLD = "oldvideo001";
const NEW = "newvideo001";
const THIRD = "thirdvid001";
const OTHER = "bvideo00001";
const REGULAR = `PL${"r".repeat(16)}`;

let database: PgliteDatabase;
let boss: PgBoss;
let mediaDir: string;
let cacheDir: string;
let admin: number;
let viewer: number;
let artCalls: [string, string | false][];
/** The renderer behind the recorded seam; none keeps the artwork as it is. */
let renderer: PlaylistArt | undefined;

const art: PlaylistArt = async (playlistId, source) => {
	artCalls.push([playlistId, source]);
	await renderer?.(playlistId, source);
};

function app() {
	const users = new Map([
		["admin", { userId: admin, isAdmin: true }],
		["viewer", { userId: viewer, isAdmin: false }],
	]);
	// Stands in for the session and token resolver: x-user names the signed-in account.
	const authenticate: Authenticate = async (c) => users.get(c.req.header("x-user") ?? "") ?? { failure: "missing" };
	return createApp({
		build: { version: "local", revision: "unknown" },
		start: "s1",
		authenticate,
		playlists: {
			database,
			storage: createStorage({ mediaDir, cacheDir }),
			queue: createTaskQueue({ database, boss, jobs: TASK_JOBS }),
			art,
		},
	});
}

function request(user: string, method: string, path: string, body?: unknown) {
	return app().request(path, {
		method,
		headers: { "x-user": user, ...(body === undefined ? {} : { "Content-Type": "application/json" }) },
		...(body === undefined ? {} : { body: JSON.stringify(body) }),
	});
}

async function json<T>(response: Response, status = 200): Promise<T> {
	const text = await response.text();
	expect(response.status, text).toBe(status);
	return JSON.parse(text) as T;
}

async function addChannel(id: string, name: string) {
	await database.db.insert(channel).values({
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

async function addVideo(
	id: string,
	channelId: string,
	title: string,
	downloadedAt: Date | null = new Date("2020-01-01Z"),
) {
	await database.db.insert(video).values({
		id,
		channelId,
		title,
		downloadedAt,
		lastRefresh: 0,
		videoType: "videos",
		active: true,
		duration: 10,
		mediaUrl: `${channelId}/${id}.mp4`,
		mediaSize: 1,
		tags: [],
		metadata: { streams: [], subtitles: [{ lang: "en", media_url: `${channelId}/${id}.en.vtt` }] },
		podcast: false,
	});
	await mkdir(join(mediaDir, channelId), { recursive: true });
	await writeFile(join(mediaDir, channelId, `${id}.mp4`), "video");
	await writeFile(join(mediaDir, channelId, `${id}.en.vtt`), "WEBVTT");
}

async function addPlaylist(
	id: string,
	options: { name: string; owner: string; type?: string; subscribed?: boolean; entries: [string, number][] },
) {
	await database.db.insert(playlist).values({
		id,
		name: options.name,
		description: "about",
		channelId: options.owner,
		channelName: options.owner ? "Owner" : "",
		active: true,
		subscribed: options.subscribed ?? false,
		sortOrder: "top",
		playlistType: options.type ?? "regular",
		lastRefresh: 1767225600,
		metadata: { playlist_thumbnail: "https://example.com/pl.jpg" },
	});
	for (const [videoId, position] of options.entries) {
		await database.db
			.insert(playlistEntry)
			.values({ playlistId: id, videoId, position, title: `title ${videoId}`, uploader: "Owner" });
	}
}

async function entryIds(playlistId: string): Promise<string[]> {
	const rows = await database.db
		.select({ videoId: playlistEntry.videoId })
		.from(playlistEntry)
		.where(eq(playlistEntry.playlistId, playlistId))
		.orderBy(asc(playlistEntry.position));
	return rows.map((row) => row.videoId);
}

async function exists(path: string): Promise<boolean> {
	return stat(path).then(
		() => true,
		() => false,
	);
}

beforeEach(async () => {
	database = await createMigratedPgliteDatabase();
	// The web process's pg-boss: it sends jobs, nobody works them here.
	boss = createBoss({ db: fromPglite(database.client), backend: "pglite" }, { role: "web" });
	await boss.start();
	await ensureQueues(boss, TASK_JOBS.keys());
	mediaDir = await mkdtemp(join(tmpdir(), "playlists-media-"));
	cacheDir = await mkdtemp(join(tmpdir(), "playlists-cache-"));
	admin = await insertAccount(database.db, {
		username: "playlist-writer",
		isStaff: true,
		isSuperuser: true,
		passwordHash: null,
	});
	viewer = await insertAccount(database.db, {
		username: "viewer",
		isStaff: false,
		isSuperuser: false,
		passwordHash: null,
	});
	artCalls = [];
	renderer = undefined;
	await addChannel(CH_A, "Channel A");
	await addChannel(CH_B, "Channel B");
	await addVideo(OLD, CH_A, "Older published");
	await addVideo(NEW, CH_A, "Newer published");
	await addVideo(THIRD, CH_A, "Third");
	await addVideo(OTHER, CH_B, "Other channel");
	// admins browse only followed channels
	await database.db.insert(channelFollow).values({ userId: admin, channelId: CH_A, createdAt: new Date() });
});

afterEach(async () => {
	await boss.stop({ graceful: false });
	await database.close();
	await rm(mediaDir, { recursive: true, force: true });
	await rm(cacheDir, { recursive: true, force: true });
});

it("derives progress per account from archived entries before pagination", async () => {
	await addPlaylist("mix", {
		name: "Mango",
		owner: CH_A,
		entries: [
			[OLD, 0],
			[NEW, 1],
			["remote", 2],
		],
	});
	await addPlaylist("empty", { name: "Empty", owner: CH_A, entries: [] });
	const list = async (user: string, status: string) =>
		(
			await json<PlaylistList>(
				await request(user, "GET", `/api/playlist/?channel=${CH_A}&progress=true&status=${status}`),
			)
		).data;
	expect(await list("admin", "new")).toMatchObject([{ playlist_id: "mix", progress_status: "new" }]);
	await setMessage(database, `${admin}:progress:${OLD}`, { youtube_id: OLD, position: 1 }, null);
	expect(await list("admin", "progress")).toMatchObject([{ playlist_id: "mix" }]);
	expect(await list("viewer", "new")).toHaveLength(1);
	await database.db.insert(videoWatch).values([OLD, NEW].map((videoId) => ({ userId: admin, videoId, watchedAt: 1 })));
	expect(await list("admin", "finished&q=mango")).toMatchObject([{ playlist_id: "mix", progress_status: "finished" }]);
	expect(await list("admin", "progress")).toEqual([]);
	await database.db.insert(playlistEntry).values({ playlistId: "mix", videoId: THIRD, position: 3, title: "Another" });
	expect(await list("admin", "progress")).toHaveLength(1);
	expect(await list("admin", "progress,finished")).toHaveLength(1);
	expect(await list("admin", "new,finished")).toHaveLength(0);
});
it("sorts visible playlists by entry count with stable ties", async () => {
	await addPlaylist("first", { name: "Alpha", owner: CH_A, entries: [[OLD, 0]] });
	await addPlaylist("second", {
		name: "Beta",
		owner: CH_A,
		entries: [
			[NEW, 0],
			[THIRD, 1],
		],
	});
	await addPlaylist("hidden", { name: "Hidden", owner: CH_B, entries: [[OTHER, 0]] });
	const ids = async (query: string) =>
		(await json<PlaylistList>(await request("admin", "GET", `/api/playlist/?${query}`))).data.map(
			(row) => row.playlist_id,
		);
	expect(await ids("sort=videos&order=desc")).toEqual(["second", "first"]);
	expect(await ids("sort=refreshed&order=desc")).toEqual(["first", "second"]);
	expect(await ids("sort=name&order=desc")).toEqual(["second", "first"]);
	expect((await request("admin", "GET", "/api/playlist/?order=bad")).status).toBe(400);
});
describe("custom playlists", () => {
	it("create and add accept an ownerless playlist and keep the order (test_custom_create_and_add_api…)", async () => {
		const created = await json<PlaylistWire>(
			await request("admin", "POST", "/api/playlist/custom/", { playlist_name: "Saved order" }),
		);
		const playlistId = created.playlist_id;
		expect(playlistId).toMatch(/^playlist_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
		expect(created).toMatchObject({
			playlist_active: false,
			playlist_channel: "",
			playlist_channel_id: "",
			playlist_description: "False",
			playlist_entries: [],
			playlist_subscribed: false,
			playlist_sort_order: "top",
			playlist_thumbnail: "False",
			playlist_type: "custom",
		});
		expect(created.playlist_last_refresh).toMatch(/^\d+$/);
		expect(artCalls).toEqual([[playlistId, false]]);

		for (const videoId of [OLD, NEW]) {
			const added = await json<PlaylistWire>(
				await request("admin", "POST", `/api/playlist/custom/${playlistId}/`, { action: "create", video_id: videoId }),
			);
			expect(added.playlist_thumbnail).toBe(`videos/o/${OLD}.jpg`);
		}
		expect(await entryIds(playlistId)).toEqual([OLD, NEW]);

		// Adding twice changes nothing.
		const again = await json<PlaylistWire>(
			await request("admin", "POST", `/api/playlist/custom/${playlistId}/`, { action: "create", video_id: OLD }),
		);
		expect(again.playlist_entries.map((entry) => entry.youtube_id)).toEqual([OLD, NEW]);

		const list = await json<PlaylistList>(await request("admin", "GET", "/api/playlist/?type=custom"));
		const listed = list.data.find((row) => row.playlist_id === playlistId);
		expect(listed?.playlist_entries).toEqual([
			{ youtube_id: OLD, title: "Older published", uploader: "Channel A", idx: 0, downloaded: true },
			{ youtube_id: NEW, title: "Newer published", uploader: "Channel A", idx: 1, downloaded: true },
		]);
		// No video thumbnail in the cache: the playlist's own artwork.
		expect(listed?.playlist_thumbnail).toBe(`/media/thumb/playlist/${playlistId}.jpg`);
		await mkdir(join(cacheDir, "videos", "o"), { recursive: true });
		await writeFile(join(cacheDir, "videos", "o", `${OLD}.jpg`), "jpeg");
		const detail = await json<PlaylistWire>(await request("viewer", "GET", `/api/playlist/${playlistId}/`));
		expect(detail.playlist_thumbnail).toBe(`/media/thumb/video/${OLD}.jpg`);
		expect(detail.playlist_last_refresh).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\+00:00$/);
	});

	it("fails to add a video that is not indexed or has no download date", async () => {
		await addVideo("nodate00001", CH_A, "Not downloaded", null);
		await addPlaylist("playlist_custom", { name: "Mine", owner: "", type: "custom", entries: [] });
		for (const videoId of ["unknown0001", "nodate00001"]) {
			expect(
				await json(
					await request("admin", "POST", "/api/playlist/custom/playlist_custom/", {
						action: "create",
						video_id: videoId,
					}),
					400,
				),
			).toEqual({ error: `failed to add video ${videoId} to playlist` });
		}
		expect(await entryIds("playlist_custom")).toEqual([]);
	});

	it("moves entries up, down, to the top and bottom and removes them", async () => {
		await addPlaylist("playlist_custom", {
			name: "Mine",
			owner: "",
			type: "custom",
			entries: [
				[OLD, 0],
				[NEW, 1],
				[THIRD, 2],
			],
		});
		const edit = async (action: string, videoId: string) =>
			(
				await json<PlaylistWire>(
					await request("admin", "POST", "/api/playlist/custom/playlist_custom/", { action, video_id: videoId }),
				)
			).playlist_entries.map((entry) => [entry.youtube_id, entry.idx]);
		expect(await edit("down", OLD)).toEqual([
			[NEW, 0],
			[OLD, 1],
			[THIRD, 2],
		]);
		expect(await edit("bottom", NEW)).toEqual([
			[OLD, 0],
			[THIRD, 1],
			[NEW, 2],
		]);
		expect(await edit("top", NEW)).toEqual([
			[NEW, 0],
			[OLD, 1],
			[THIRD, 2],
		]);
		expect(await edit("up", THIRD)).toEqual([
			[NEW, 0],
			[THIRD, 1],
			[OLD, 2],
		]);
		expect(await edit("remove", THIRD)).toEqual([
			[NEW, 0],
			[OLD, 1],
		]);
		expect(await entryIds("playlist_custom")).toEqual([NEW, OLD]);
		expect(artCalls.at(-1)).toEqual(["playlist_custom", `videos/n/${NEW}.jpg`]);
	});

	it("skips watched videos when moving with hide_watched, and acts on the last entry for an unknown video", async () => {
		await addPlaylist("playlist_custom", {
			name: "Mine",
			owner: "",
			type: "custom",
			entries: [
				[OLD, 0],
				[NEW, 1],
				[THIRD, 2],
			],
		});
		await database.db.insert(userSettings).values({ userId: admin, values: { hide_watched: true } });
		await database.db.insert(videoWatch).values({ userId: admin, videoId: NEW, watchedAt: 1 });
		const edit = async (action: string, videoId: string) =>
			(
				await json<PlaylistWire>(
					await request("admin", "POST", "/api/playlist/custom/playlist_custom/", { action, video_id: videoId }),
				)
			).playlist_entries.map((entry) => entry.youtube_id);
		// Up and down pass over the watched NEW in one step.
		expect(await edit("up", THIRD)).toEqual([THIRD, OLD, NEW]);
		expect(await edit("down", OLD)).toEqual([THIRD, NEW, OLD]);
		expect(await edit("down", THIRD)).toEqual([NEW, OLD, THIRD]);
		// Python's index -1: the last entry moves.
		expect(await edit("top", "notinlist01")).toEqual([THIRD, NEW, OLD]);
	});

	it("answers 404 for an unknown playlist, 400 for a regular one and validates the body first", async () => {
		await addPlaylist(REGULAR, { name: "Regular", owner: CH_A, entries: [] });
		expect(
			await json(
				await request("admin", "POST", "/api/playlist/custom/PLunknown0000000/", { action: "top", video_id: OLD }),
				404,
			),
		).toEqual({ error: "playlist not found" });
		expect(
			await json(
				await request("admin", "POST", `/api/playlist/custom/${REGULAR}/`, { action: "top", video_id: OLD }),
				400,
			),
		).toEqual({ error: `playlist with ID ${REGULAR} is not custom` });
		expect(
			await json(
				await request("admin", "POST", "/api/playlist/custom/PLunknown0000000/", { action: "explode", video_id: "" }),
				400,
			),
		).toEqual({ action: ['"explode" is not a valid choice.'], video_id: ["This field may not be blank."] });
		expect(await json(await request("admin", "POST", "/api/playlist/custom/", {}), 400)).toEqual({
			playlist_name: ["This field is required."],
		});
		expect(await json(await request("admin", "POST", "/api/playlist/custom/", [1]), 400)).toEqual({
			non_field_errors: ["Invalid data. Expected a dictionary, but got list."],
		});
	});

	it("keeps migrated entries in their stored order", async () => {
		await addPlaylist("playlist_migrated", {
			name: "Migrated",
			owner: "",
			type: "custom",
			entries: [
				[THIRD, 7],
				[OLD, 2],
				["gone0000001", 5],
			],
		});
		const detail = await json<PlaylistWire>(await request("admin", "GET", "/api/playlist/playlist_migrated/"));
		expect(detail.playlist_entries.map((entry) => [entry.youtube_id, entry.idx, entry.downloaded])).toEqual([
			[OLD, 2, true],
			["gone0000001", 5, false],
			[THIRD, 7, true],
		]);
	});
});

describe("indexed playlists", () => {
	it("filters and orders the list like QueryBuilder (test_query_building)", async () => {
		await addPlaylist("playlist-regular", { name: "Regular", owner: CH_A, subscribed: true, entries: [] });
		await addPlaylist("playlist-custom", { name: "Custom", owner: CH_A, type: "custom", entries: [] });
		const ids = async (query: string) =>
			(await json<PlaylistList>(await request("admin", "GET", `/api/playlist/${query}`))).data.map(
				(row) => row.playlist_id,
			);
		expect(await ids(`?channel=${CH_A}&subscribed=true&type=regular`)).toEqual(["playlist-regular"]);
		expect(await ids("?type=custom")).toEqual(["playlist-custom"]);
		expect(await ids("")).toEqual(["playlist-custom", "playlist-regular"]);
		expect(await ids("?subscribed=")).toEqual(["playlist-custom", "playlist-regular"]);
		expect(await ids("?subscribed=false")).toEqual(["playlist-custom"]);
		expect(await json(await request("admin", "GET", "/api/playlist/?type=invalid"), 400)).toEqual({
			type: ['"invalid" is not a valid choice.'],
		});
		expect(await json(await request("admin", "GET", "/api/playlist/?subscribed=maybe&page=x"), 400)).toEqual({
			subscribed: ["Must be a valid boolean."],
			page: ["A valid integer is required."],
		});
	});

	it("lists only the library's playlists unless a channel is named", async () => {
		await addPlaylist("pl-followed", { name: "A", owner: CH_A, entries: [] });
		await addPlaylist("pl-other", { name: "B", owner: CH_B, entries: [[OLD, 0]] });
		await addPlaylist("pl-mine", {
			name: "C",
			owner: "",
			type: "custom",
			entries: [
				[OTHER, 0],
				[OLD, 1],
			],
		});
		await addPlaylist("pl-theirs", { name: "D", owner: "", type: "custom", entries: [[OTHER, 0]] });
		const ids = async (user: string, query = "") =>
			(await json<PlaylistList>(await request(user, "GET", `/api/playlist/${query}`))).data.map(
				(row) => row.playlist_id,
			);
		expect(await ids("admin")).toEqual(["pl-followed", "pl-mine"]);
		expect(await ids("viewer")).toEqual([]);
		expect(await ids("viewer", `?channel=${CH_B}`)).toEqual(["pl-other"]);
		const page = await json<PlaylistList>(await request("admin", "GET", "/api/playlist/"));
		expect(page.paginate).toMatchObject({ page_size: 100, total_hits: 2, current_page: 0 });
	});

	it("changes the sort order and answers with the stored json_data", async () => {
		await addPlaylist(REGULAR, {
			name: "Regular",
			owner: CH_A,
			subscribed: true,
			entries: [
				[OLD, 0],
				["gone0000001", 4],
			],
		});
		const updated = await json<PlaylistWire>(
			await request("admin", "POST", `/api/playlist/${REGULAR}/`, { playlist_sort_order: "bottom" }),
		);
		expect(updated).toMatchObject({
			playlist_sort_order: "bottom",
			playlist_last_refresh: "1767225600",
			playlist_thumbnail: "https://example.com/pl.jpg",
		});
		// The answer is json_data as loaded; save_playlist stores the entries numbered from 0 again.
		expect(updated.playlist_entries.map((entry) => entry.idx)).toEqual([0, 4]);
		const detail = await json<PlaylistWire>(await request("viewer", "GET", `/api/playlist/${REGULAR}/`));
		expect(detail.playlist_sort_order).toBe("bottom");
		expect(detail.playlist_entries.map((entry) => entry.idx)).toEqual([0, 1]);
	});

	it("subscribes a playlist and queues subscribe_to once", async () => {
		await addPlaylist(REGULAR, { name: "Regular", owner: CH_A, entries: [] });
		const first = await json<PlaylistWire>(
			await request("admin", "POST", `/api/playlist/${REGULAR}/`, { playlist_subscribed: true }),
		);
		expect(first.playlist_subscribed).toBe(true);
		await json(await request("admin", "POST", `/api/playlist/${REGULAR}/`, { playlist_subscribed: true }));
		const runs = await database.rows(sql`SELECT task_id FROM task_run WHERE name = 'subscribe_to'`);
		expect(runs).toHaveLength(1);
		const jobs = await boss.findJobs("subscribe_to");
		expect(jobs.map((job) => (job.data as { data: unknown }).data)).toEqual([
			{ url_str: REGULAR, expected_type: "playlist", account_id: admin },
		]);
		const off = await json<PlaylistWire>(
			await request("admin", "POST", `/api/playlist/${REGULAR}/`, { playlist_subscribed: false }),
		);
		expect(off.playlist_subscribed).toBe(false);
	});

	it("refuses custom playlists, unknown playlists and empty updates", async () => {
		await addPlaylist("playlist_custom", { name: "Mine", owner: "", type: "custom", entries: [] });
		await addPlaylist(REGULAR, { name: "Regular", owner: CH_A, entries: [] });
		expect(
			await json(await request("admin", "POST", "/api/playlist/playlist_custom/", { playlist_subscribed: true }), 400),
		).toEqual({ error: "playlist with ID playlist_custom is custom" });
		expect(await json(await request("admin", "POST", "/api/playlist/PLunknown0000000/", {}), 404)).toEqual({
			error: "playlist not found",
		});
		expect(await json(await request("admin", "POST", `/api/playlist/${REGULAR}/`, {}), 400)).toEqual({
			error: "expect playlist_subscribed or playlist_sort_order",
		});
		expect(await json(await request("admin", "GET", "/api/playlist/PLunknown0000000/"), 404)).toEqual({
			error: "playlist not found",
		});
	});

	it("subscribes in bulk through one subscribe_to task", async () => {
		const started = await json<{ message: string; task_id: string; status: string }>(
			await request("admin", "POST", "/api/playlist/", {
				data: [
					{ playlist_id: "PLone", playlist_subscribed: true },
					{ playlist_id: "PLtwo", playlist_subscribed: "True" },
				],
			}),
		);
		expect(started).toMatchObject({ message: "playlist subscribe task started", status: "PENDING" });
		expect((await readTaskRun(database, started.task_id))?.name).toBe("subscribe_to");
		const [job] = await boss.findJobs("subscribe_to", { id: started.task_id });
		expect(job).toBeDefined();
		expect((job?.data as { data: unknown } | undefined)?.data).toEqual({
			url_str: "PLone PLtwo",
			expected_type: "playlist",
			account_id: admin,
		});
		expect(await json(await request("admin", "POST", "/api/playlist/", { data: [] }), 400)).toEqual({
			error: "nothing to subscribe",
		});
		expect(await json(await request("admin", "POST", "/api/playlist/", { data: "nope" }), 400)).toEqual({
			data: { non_field_errors: ['Expected a list of items but got type "str".'] },
		});
		expect(
			await json(
				await request("admin", "POST", "/api/playlist/", {
					data: [{ playlist_id: "PLone", playlist_subscribed: true }, { playlist_subscribed: false }, null, "x"],
				}),
				400,
			),
		).toEqual({
			data: {
				1: { playlist_id: ["This field is required."], playlist_subscribed: ['"False" is not a valid choice.'] },
				2: ["This field may not be null."],
				3: { non_field_errors: ["Invalid data. Expected a dictionary, but got str."] },
			},
		});
	});
});

describe("deleting playlists", () => {
	beforeEach(async () => {
		await addPlaylist(REGULAR, {
			name: "Regular",
			owner: CH_A,
			entries: [
				[OLD, 0],
				["gone0000001", 1],
				[NEW, 2],
			],
		});
		await addPlaylist("playlist_other", {
			name: "Other",
			owner: "",
			type: "custom",
			entries: [
				[NEW, 0],
				[THIRD, 1],
			],
		});
	});

	it("deletes only the playlist and its entries without delete_videos", async () => {
		expect((await request("admin", "DELETE", `/api/playlist/${REGULAR}/`)).status).toBe(204);
		expect(await database.db.select().from(playlist).where(eq(playlist.id, REGULAR))).toEqual([]);
		expect(await entryIds(REGULAR)).toEqual([]);
		expect((await database.db.select({ id: video.id }).from(video)).map((row) => row.id).sort()).toEqual(
			[NEW, OLD, OTHER, THIRD].sort(),
		);
		expect(await exists(join(mediaDir, CH_A, `${OLD}.mp4`))).toBe(true);
		expect(await json(await request("admin", "GET", `/api/playlist/${REGULAR}/`), 404)).toEqual({
			error: "playlist not found",
		});
	});

	it("deletes the archived videos and their files with delete_videos", async () => {
		expect((await request("admin", "DELETE", `/api/playlist/${REGULAR}/?delete_videos=true`)).status).toBe(204);
		expect((await database.db.select({ id: video.id }).from(video)).map((row) => row.id).sort()).toEqual(
			[OTHER, THIRD].sort(),
		);
		for (const name of [`${OLD}.mp4`, `${OLD}.en.vtt`, `${NEW}.mp4`, `${NEW}.en.vtt`]) {
			expect(await exists(join(mediaDir, CH_A, name))).toBe(false);
		}
		expect(await readFile(join(mediaDir, CH_A, `${THIRD}.mp4`), "utf8")).toBe("video");
		// A custom playlist drops the deleted video; the playlist itself is gone.
		expect(await entryIds("playlist_other")).toEqual([THIRD]);
		expect(await database.db.select().from(playlist).where(eq(playlist.id, REGULAR))).toEqual([]);
	});

	it("validates delete_videos and fails for a playlist that is not indexed, as Django does", async () => {
		expect(await json(await request("admin", "DELETE", `/api/playlist/${REGULAR}/?delete_videos=maybe`), 400)).toEqual({
			delete_videos: ["Must be a valid boolean."],
		});
		expect((await request("admin", "DELETE", "/api/playlist/PLunknown0000000/")).status).toBe(500);
	});
});

describe("permissions and methods", () => {
	it("lets every account read and only administrators write, like AdminWriteOnly", async () => {
		await addPlaylist(REGULAR, { name: "Regular", owner: CH_A, entries: [] });
		expect((await request("viewer", "GET", `/api/playlist/${REGULAR}/`)).status).toBe(200);
		expect((await request("viewer", "GET", "/api/playlist/")).status).toBe(200);
		for (const [method, path, body] of [
			["POST", "/api/playlist/", { data: [] }],
			["POST", "/api/playlist/custom/", { playlist_name: "Mine" }],
			["POST", `/api/playlist/custom/${REGULAR}/`, { action: "top", video_id: OLD }],
			["POST", `/api/playlist/${REGULAR}/`, { playlist_sort_order: "bottom" }],
			["DELETE", `/api/playlist/${REGULAR}/`, undefined],
			["PUT", "/api/playlist/", undefined],
		] as const) {
			expect(await json(await request("viewer", method, path, body), 403)).toEqual({
				detail: "You do not have permission to perform this action.",
			});
		}
		expect((await app().request("/api/playlist/")).status).toBe(403);
	});

	it("answers 405 with Allow for methods the views lack", async () => {
		const custom = await request("viewer", "GET", "/api/playlist/custom/");
		expect(await json(custom, 405)).toEqual({ detail: 'Method "GET" not allowed.' });
		expect(custom.headers.get("Allow")).toBe("POST, OPTIONS");
		const put = await request("admin", "PUT", `/api/playlist/${REGULAR}/`);
		expect(put.status).toBe(405);
		expect(put.headers.get("Allow")).toBe("GET, POST, DELETE, HEAD, OPTIONS");
	});
});

describe("playlist artwork that cannot be rendered", () => {
	async function errorsLogged(work: () => Promise<void>): Promise<unknown[][]> {
		const logged: unknown[][] = [];
		const spy = vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => {
			logged.push(args);
		});
		try {
			await work();
		} finally {
			spy.mockRestore();
		}
		return logged;
	}

	it("creates and edits a custom playlist without ffmpeg and ffprobe, logging why the artwork stays", async () => {
		const appDir = await mkdtemp(join(tmpdir(), "playlists-app-"));
		try {
			await mkdir(join(appDir, "static", "img"), { recursive: true });
			await writeFile(join(appDir, "static", "img", "default-playlist-thumb.jpg"), "placeholder");
			for (const videoId of [OLD, NEW]) {
				await mkdir(join(cacheDir, "videos", videoId[0] ?? ""), { recursive: true });
				await writeFile(join(cacheDir, "videos", videoId[0] ?? "", `${videoId}.jpg`), "jpeg");
			}
			const missing = join(appDir, "no-such-tool");
			renderer = videoThumbs({
				storage: createStorage({ mediaDir, cacheDir }),
				appDir,
				tools: { ffmpeg: missing, ffprobe: missing },
			}).playlistArt;

			let playlistId = "";
			const logged = await errorsLogged(async () => {
				const created = await json<PlaylistWire>(
					await request("admin", "POST", "/api/playlist/custom/", { playlist_name: "No tools" }),
				);
				playlistId = created.playlist_id;
				for (const videoId of [OLD, NEW]) {
					await json<PlaylistWire>(
						await request("admin", "POST", `/api/playlist/custom/${playlistId}/`, {
							action: "create",
							video_id: videoId,
						}),
					);
				}
				const moved = await json<PlaylistWire>(
					await request("admin", "POST", `/api/playlist/custom/${playlistId}/`, { action: "top", video_id: NEW }),
				);
				expect(moved.playlist_entries.map((entry) => entry.youtube_id)).toEqual([NEW, OLD]);
			});
			expect(await entryIds(playlistId)).toEqual([NEW, OLD]);
			expect(artCalls.map(([, source]) => source)).toEqual([
				false,
				`videos/o/${OLD}.jpg`,
				`videos/o/${OLD}.jpg`,
				`videos/n/${NEW}.jpg`,
			]);
			// The placeholder and then the first video's thumbnail went to the missing ffprobe; each failure is logged
			// with its cause.
			expect(logged).toHaveLength(4);
			for (const [message, cause] of logged) {
				expect(message).toBe(`${playlistId}: playlist artwork not rendered, the previous artwork stays`);
				expect(cause).toMatchObject({ code: "ENOENT" });
			}
			expect(await exists(join(cacheDir, "playlists", `${playlistId}.jpg`))).toBe(false);
		} finally {
			await rm(appDir, { recursive: true, force: true });
		}
	});

	it("keeps the edit when the renderer fails", async () => {
		await addPlaylist("playlist_custom", { name: "Mine", owner: "", type: "custom", entries: [[OLD, 0]] });
		const failure = new ToolError("ffmpeg could not convert the image: broken encoder");
		renderer = async () => {
			throw failure;
		};
		const logged = await errorsLogged(async () => {
			const added = await json<PlaylistWire>(
				await request("admin", "POST", "/api/playlist/custom/playlist_custom/", { action: "create", video_id: NEW }),
			);
			expect(added.playlist_entries.map((entry) => entry.youtube_id)).toEqual([OLD, NEW]);
		});
		expect(await entryIds("playlist_custom")).toEqual([OLD, NEW]);
		expect(logged).toEqual([["playlist_custom: playlist artwork not rendered, the previous artwork stays", failure]]);
	});

	it("still fails the edit, unchanged, on a failure Django has too", async () => {
		await addPlaylist("playlist_custom", { name: "Mine", owner: "", type: "custom", entries: [[OLD, 0]] });
		renderer = async () => {
			throw new Error("cannot identify image file videos/o/oldvideo001.jpg");
		};
		const logged = await errorsLogged(async () => {
			const response = await request("admin", "POST", "/api/playlist/custom/playlist_custom/", {
				action: "create",
				video_id: NEW,
			});
			expect(response.status).toBe(500);
		});
		expect(await entryIds("playlist_custom")).toEqual([OLD]);
		// Hono's error handler logs the cause of every 500.
		expect(logged.flat()).toContainEqual(
			expect.objectContaining({ message: "cannot identify image file videos/o/oldvideo001.jpg" }),
		);
	});
});
