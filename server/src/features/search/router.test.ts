import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { sql } from "drizzle-orm";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../../app.ts";
import { connectPostgres, type Database } from "../../shared/db/client.ts";
import { createPgliteDatabase } from "../../shared/db/pglite.ts";
import { channel, playlist, playlistEntry, subtitleFragment, video, videoWatch } from "../../shared/db/schema/index.ts";
import { searchQuery, searchVector } from "../../shared/db/search.ts";
import { migrateAtStartup } from "../../shared/db/startup.ts";
import { holdTestDatabase, postgresSettingsFromUrl, resetDatabase } from "../../shared/db/testing.ts";
import type { Authenticate } from "../../shared/middleware/auth.ts";
import { createStorage } from "../../shared/storage/index.ts";
import { insertAccount } from "../auth/accounts.ts";
import { applyStartupDefaults } from "../settings/index.ts";
import { parseSearch } from "./parser.ts";

// Ported from backend/common/tests/test_postgres_search.py, plus the merge, grouping and index checks of archive search.
// Runs on PGlite and, when SERVER_TEST_POSTGRES_URL is set (CI), on PostgreSQL 18 as the restricted role.
// The answers equal Django's on the contract corpus (contract/cases/15-search.json, parity harness).

const postgresUrl = process.env.SERVER_TEST_POSTGRES_URL;
if (process.env.CI && !postgresUrl) throw new Error("SERVER_TEST_POSTGRES_URL must be set in CI");
// Other test files empty the same database; they take turns. Waiting may take minutes.
beforeAll(
	async () => (postgresUrl ? await holdTestDatabase(postgresSettingsFromUrl(postgresUrl)) : undefined),
	600_000,
);

type Backend = { name: string; open(): Promise<Database> };
const backends: Backend[] = [{ name: "PGlite", open: () => createPgliteDatabase() }];
if (postgresUrl) {
	backends.push({
		name: "PostgreSQL",
		async open() {
			const database = connectPostgres(postgresSettingsFromUrl(postgresUrl));
			await resetDatabase(database);
			return database;
		},
	});
}

describe("parseSearch", () => {
	it("keeps the selector tail and the filters of the selected kind", () => {
		expect(parseSearch("video:cats active:yes")).toEqual({ kind: "video", terms: "cats", filters: { active: true } });
		expect(parseSearch("full:hello lang:en source:auto")).toEqual({
			kind: "full",
			terms: "hello",
			filters: { lang: "en", source: "auto" },
		});
	});

	it("treats unknown selectors and foreign filters as terms", () => {
		expect(parseSearch("unknown:alpha")).toEqual({ kind: "simple", terms: "unknown:alpha", filters: {} });
		expect(parseSearch("alpha active:yes")).toEqual({ kind: "simple", terms: "alpha active:yes", filters: {} });
		expect(parseSearch("channel:x lang:en Subscribed:no subscribed:NO")).toEqual({
			kind: "channel",
			terms: "x lang:en Subscribed:no",
			filters: { subscribed: false },
		});
	});

	it("reads a filter right after the selector and an empty selector as no terms", () => {
		expect(parseSearch("video:channel:beta")).toEqual({ kind: "video", terms: "", filters: { channel: "beta" } });
		expect(parseSearch(" \u3000video:  ")).toEqual({ kind: "video", terms: "", filters: {} });
		expect(parseSearch("")).toEqual({ kind: "simple", terms: "", filters: {} });
	});
});

describe.each(backends)("/api/search/ on $name", (backend) => {
	let database: Database;
	let cacheDir: string;
	let request: (user: string | null, query?: string, init?: RequestInit) => Promise<Response>;
	const users = new Map<string, number>();

	const CHANNEL = "search-channel";

	beforeEach(async () => {
		database = await backend.open();
		await migrateAtStartup(database);
		await applyStartupDefaults(database);
		cacheDir = await mkdtemp(join(tmpdir(), "search-cache-"));
		const authenticate: Authenticate = async (c) => {
			const id = users.get(c.req.header("x-user") ?? "");
			return id === undefined ? { failure: "missing" } : { userId: id, isAdmin: false };
		};
		const storage = createStorage({ mediaDir: cacheDir, cacheDir });
		const app = createApp({
			build: { version: "local", revision: "unknown" },
			start: "s1",
			authenticate,
			search: { database, storage },
		});
		request = async (user, query, init = {}) =>
			app.request(query === undefined ? "/api/search/" : `/api/search/?query=${encodeURIComponent(query)}`, {
				...init,
				headers: user === null ? {} : { "x-user": user },
			});
		const { db } = database;
		users.clear();
		for (const name of ["search-user", "other-user"]) {
			users.set(
				name,
				await insertAccount(db, { username: name, passwordHash: null, isStaff: false, isSuperuser: false }),
			);
		}
		await db.insert(channel).values({
			id: CHANNEL,
			name: "Search Channel",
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
		for (const [id, title] of [
			["search-exact", "Mango Orchard"],
			["search-prefix", "Mango Orchards"],
			["search-typo", "Mango Orhcard"],
		] as const) {
			await db.insert(video).values({
				id,
				channelId: CHANNEL,
				title,
				description: "",
				lastRefresh: 0,
				videoType: "videos",
				active: true,
				duration: 100,
				mediaUrl: `${CHANNEL}/${id}.mp4`,
				mediaSize: 10,
				tags: [],
				metadata: {},
				podcast: false,
			});
		}
		await db.insert(playlist).values({
			id: "search-playlist",
			name: "Mango Orchard Mix",
			channelId: "",
			channelName: "",
			active: true,
			subscribed: false,
			sortOrder: "top",
			playlistType: "custom",
			lastRefresh: 0,
			metadata: {},
		});
		await db.insert(playlistEntry).values([
			{ playlistId: "search-playlist", videoId: "search-prefix", position: 0, title: "Mango Orchards", uploader: null },
			{ playlistId: "search-playlist", videoId: "gone-video", position: 1, title: "Gone", uploader: null },
		]);
		await db.insert(subtitleFragment).values({
			videoId: "search-exact",
			language: "en",
			source: "auto",
			position: 0,
			start: 1,
			end: 2,
			text: '<img src=x onerror="alert(1)"> Mango',
			metadata: {},
		});
	});

	afterEach(async () => {
		await database.close();
		await rm(cacheDir, { recursive: true, force: true });
	});

	type Json = Record<string, unknown>;
	async function results(query: string, user = "search-user"): Promise<Record<string, Json[]>> {
		const response = await request(user, query);
		expect(response.status).toBe(200);
		return ((await response.json()) as { results: Record<string, Json[]> }).results;
	}

	it("ranks exact before prefix and finds the typo, bounded", async () => {
		const items = (await results("video:mango orchard")).video_results ?? [];
		expect(items.slice(0, 2).map((item) => item.youtube_id)).toEqual(["search-exact", "search-prefix"]);
		expect(items.map((item) => item.youtube_id)).toContain("search-typo");
		expect(items.length).toBeLessThanOrEqual(30);
		expect(items[0]?._score).toBe(3);
	});

	it("puts an exact ID first, case-sensitively", async () => {
		for (const [query, group, key] of [
			["search-exact", "video_results", "youtube_id"],
			["search-channel", "channel_results", "channel_id"],
			["search-playlist", "playlist_results", "playlist_id"],
		] as const) {
			const first = (await results(query))[group]?.[0];
			expect(first?.[key]).toBe(query);
			expect(first?._score).toBe(4);
		}
		for (const item of (await results("SEARCH-EXACT")).video_results ?? []) {
			expect(item._score).toBeLessThan(4);
		}
	});

	it("answers subtitle fragments in Django's render contract, markup escaped", async () => {
		const [item] = (await results("full:mango lang:en")).fulltext_results ?? [];
		expect(item).toMatchObject({
			_index: "subtitle",
			subtitle_fragment_id: "search-exact-en-0",
			title: "Mango Orchard",
			subtitle_channel: "Search Channel",
			subtitle_channel_id: CHANNEL,
			subtitle_start: "00:00:01.000",
			subtitle_end: "00:00:02.000",
			vid_thumb_url: "/media/thumb/video/search-exact.jpg",
		});
		const line = String(item?.subtitle_line);
		expect(line).toContain("&lt;img");
		expect(line).not.toContain("<img");
		expect(line).toContain('<span class="settings-current">Mango</span>');
	});

	it("groups the kinds, merges by score then name, and adds the account's watched state", async () => {
		await database.db
			.insert(videoWatch)
			.values({ userId: users.get("search-user") ?? 0, videoId: "search-exact", watchedAt: 1767312000 });
		const response = await request("search-user", "");
		const answer = (await response.json()) as { results: Record<string, Json[]>; queryType: string };
		expect(answer.queryType).toBe("simple");
		expect(Object.keys(answer.results)).toEqual([
			"video_results",
			"channel_results",
			"playlist_results",
			"fulltext_results",
		]);
		expect(answer.results.video_results?.map((item) => item.youtube_id)).toEqual([
			"search-exact",
			"search-prefix",
			"search-typo",
		]);
		expect(answer.results.video_results?.[0]?.player).toMatchObject({ watched: true, watched_date: 1767312000 });
		expect(answer.results.video_results?.[1]?.player).toMatchObject({ watched: false });
		const other = await results("", "other-user");
		expect(other.video_results?.[0]?.player).toMatchObject({ watched: false });
		expect(answer.results.channel_results?.[0]).toMatchObject({ _index: "channel", _score: 1, channel_id: CHANNEL });
	});

	it("shows a playlist with its first downloaded video's cached thumbnail", async () => {
		const before = (await results("playlist:")).playlist_results?.[0];
		expect(before).toMatchObject({
			playlist_thumbnail: "/media/thumb/playlist/search-playlist.jpg",
			playlist_entries: [
				{ youtube_id: "search-prefix", idx: 0, title: "Mango Orchards", uploader: null, downloaded: true },
				{ youtube_id: "gone-video", idx: 1, title: "Gone", uploader: null, downloaded: false },
			],
			playlist_last_refresh: "1970-01-01T00:00:00+00:00",
		});
		// Only YouTube video IDs have a cache path; /media/thumb/video/ serves no other.
		const { db } = database;
		const [row] = await db.select().from(video).where(sql`${video.id} = 'search-prefix'`);
		if (!row) throw new Error("missing video");
		await db.insert(video).values({ ...row, id: "mangoVid001" });
		await db.update(playlistEntry).set({ videoId: "mangoVid001" }).where(sql`${playlistEntry.position} = 0`);
		expect((await results("playlist:")).playlist_results?.[0]?.playlist_thumbnail).toBe(
			"/media/thumb/playlist/search-playlist.jpg",
		);
		const thumb = join(cacheDir, "videos", "m", "mangoVid001.jpg");
		await mkdir(dirname(thumb), { recursive: true });
		await writeFile(thumb, "jpg");
		expect((await results("playlist:")).playlist_results?.[0]?.playlist_thumbnail).toBe(
			"/media/thumb/video/mangoVid001.jpg",
		);
	});

	it("answers Django's errors", async () => {
		expect((await request("search-user")).status).toBe(400);
		expect(await (await request("search-user")).json()).toEqual({ message: "no search query specified" });
		// DRF answers a request without credentials 403 (session authentication comes first).
		expect((await request(null, "mango")).status).toBe(403);
		const post = await request("search-user", "mango", { method: "POST" });
		expect(post.status).toBe(405);
		expect(await post.json()).toEqual({ detail: 'Method "POST" not allowed.' });
	});

	it("builds the full-text and trigram expressions the indexes are defined on", async () => {
		// Django's ranking itself scans: ts_rank > 0 holds for every row of a multi-word query (see shared/db/search.ts).
		// What the search reads share with the indexes are these expressions; a drift would silently drop them.
		const checks: [string, ReturnType<typeof sql>][] = [
			[
				"video_text_fts",
				sql`select id from video where ${searchVector([video.title, video.description])} @@ ${searchQuery("mango")}`,
			],
			["video_title_trgm", sql`select id from video where ${video.title} % 'mango'`],
			[
				"channel_text_fts",
				sql`select id from channel where ${searchVector([channel.name, channel.description])} @@ ${searchQuery("mango")}`,
			],
			[
				"playlist_text_fts",
				sql`select id from playlist where ${searchVector([playlist.name, playlist.description])} @@ ${searchQuery("mango")}`,
			],
			[
				"subtitle_text_fts",
				sql`select id from subtitle_fragment where ${searchVector([subtitleFragment.text])} @@ ${searchQuery("mango")}`,
			],
		];
		for (const [index, query] of checks) {
			const plan = await database.transaction(async (tx) => {
				await tx.rows(sql`set local enable_seqscan = off`);
				return (await tx.rows(sql`explain ${query}`)).map((row) => String(Object.values(row)[0])).join("\n");
			});
			expect(plan, index).toContain(index);
			expect(plan, index).not.toMatch(/Seq Scan/);
		}
	});
});
