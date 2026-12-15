import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { asc, eq, type SQL, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../../app.ts";
import { type AppDatabase, connectPostgres, type Database, schema } from "../../shared/db/client.ts";
import { createMigratedPgliteDatabase } from "../../shared/db/pglite.ts";
import { channel, playlist, playlistEntry, subtitleFragment, video, videoWatch } from "../../shared/db/schema/index.ts";
import { icontains, iexact, rankedMatch, searchQuery, searchRank, searchVector } from "../../shared/db/search.ts";
import { migrateAtStartup } from "../../shared/db/startup.ts";
import { holdTestDatabase, postgresSettingsFromUrl, resetDatabase } from "../../shared/db/testing.ts";
import type { Authenticate } from "../../shared/middleware/auth.ts";
import { createStorage } from "../../shared/storage/index.ts";
import { insertAccount } from "../auth/accounts.ts";
import { searchChannels } from "../channels/index.ts";
import { applyStartupDefaults } from "../settings/index.ts";
import { searchSubtitles, searchVideos } from "../videos/index.ts";
import { parseSearch } from "./parser.ts";
import { searchPlaylists } from "./playlists.ts";

// Ported from django:common/tests/test_postgres_search.py, plus the merge, grouping and index checks of archive search.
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
const backends: Backend[] = [{ name: "PGlite", open: createMigratedPgliteDatabase }];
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
	let request: (user: string | null, query?: string, init?: RequestInit, web?: boolean) => Promise<Response>;
	const users = new Map<string, number>();
	let booksEnabled = false;

	const CHANNEL = "search-channel";

	beforeEach(async () => {
		booksEnabled = false;
		database = await backend.open();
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
			search: { database, storage, booksEnabled: async () => booksEnabled },
		});
		request = async (user, query, init = {}, web = false) =>
			app.request(
				query === undefined
					? "/api/search/"
					: `/api/search/?query=${encodeURIComponent(query)}${web ? "&syntax=web" : ""}`,
				{
					...init,
					headers: user === null ? {} : { "x-user": user },
				},
			);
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

	async function web(query: string) {
		const response = await request("search-user", query, {}, true);
		expect(response.status).toBe(200);
		return ((await response.json()) as { results: Record<string, Json[]> }).results;
	}
	it("combines subscription states across channel and playlist results", async () => {
		const mixed = await web("-subscribed");
		expect(mixed.channel_results?.length).toBeGreaterThan(0);
		expect(mixed.playlist_results?.length).toBeGreaterThan(0);
		expect(mixed.video_results).toEqual([]);
		expect((await web("type:channel,playlist +subscribed")).playlist_results).toEqual([]);
		expect((await web("channel: subscribed:none")).channel_results).toEqual([]);
		expect((await web("playlist: subscribed:yes,no")).playlist_results).toHaveLength(1);
	});
	it("combines account progress with a quoted phrase and exclusions", async () => {
		await database.db
			.insert(videoWatch)
			.values({ userId: users.get("search-user") ?? 0, videoId: "search-exact", watchedAt: 1 });
		expect(
			(await web('type:video status:watched "Mango Orchard" -apple')).video_results?.map((row) => row.youtube_id),
		).toEqual(["search-exact"]);
		expect((await web("playlist: status:new")).playlist_results).toHaveLength(1);
		expect((await web("type:video status:progress")).video_results).toEqual([]);
	});
	it("filters by indexed media type before limiting, including type-only searches", async () => {
		await database.db.update(video).set({ videoType: "shorts" }).where(eq(video.id, "search-prefix"));
		expect((await web("type:short")).video_results?.map((row) => row.youtube_id)).toEqual(["search-prefix"]);
		expect((await web("mango type:video")).video_results).toHaveLength(2);
		expect((await web("video:mango type:short active:yes")).video_results).toHaveLength(1);
		expect((await web("full:mango type:short")).fulltext_results).toHaveLength(0);
		expect((await web("type:video")).playlist_results).toEqual([]);
	});
	it("finds required terms and short videos past the first 30 rows", async () => {
		await database.db.execute(sql`
 INSERT INTO video (id,title,published,last_refresh,video_type,active,duration,media_url,media_size,tags,metadata,channel_id,podcast)
 SELECT 'r'||lpad(n::text,10,'0'),'A Mango Orchard','2025-01-03',0,'videos',true,1,'sample.mp4',1,'[]','{}',${CHANNEL},false
 FROM generate_series(1,35) AS n
 `);
		await database.db.update(video).set({ videoType: "shorts" }).where(eq(video.id, "search-typo"));
		expect((await web("type:short +mango")).video_results?.map((row) => row.youtube_id)).toEqual(["search-typo"]);
		expect((await web("video:+mango -orchard")).video_results).toHaveLength(2);
	});
	it("enforces terms, phrases and exclusions even on fuzzy near matches", async () => {
		const ids = async (query: string) => (await web(query)).video_results?.map((row) => row.youtube_id);
		expect(await ids('video:"Mango Orchard"')).toEqual(["search-exact"]);
		expect(await ids("video:+mango +orchard")).toEqual(["search-exact"]);
		expect(await ids("video:+mango -orchard -orchards")).toEqual(["search-typo"]);
		expect(await ids('video:-"mango orchard"')).toHaveLength(2);
		expect((await ids("video:orchard OR orchards +mango"))?.sort()).toEqual(["search-exact", "search-prefix"]);
		expect(await ids("video:+missing OR orchard")).toEqual([]);
		expect((await web("channel:+search -channel")).channel_results).toEqual([]);
		expect((await web('playlist:"orchard mix"')).playlist_results).toHaveLength(1);
		expect((await web("full:+mango -mango lang:en")).fulltext_results).toEqual([]);
		expect((await web("full:+mango -apple lang:en")).fulltext_results).toHaveLength(1);
	});
	it("only returns enabled audiobook results, with the current account's library summary", async () => {
		await database.db.insert(schema.audiobook).values({
			title: "Distant Stars",
			author: "Mango",
			sourceKind: "video",
			youtubeTitle: "Stars",
			status: "queued",
			folder: "Stars",
		});
		expect((await web("type:audiobook")).audiobook_results).toEqual([]);
		booksEnabled = true;
		for (const query of [
			"type:video,audiobook",
			"+type:video +type:audiobook",
			"-type:channel,playlist,stream,short",
		]) {
			const mixed = await web(query);
			expect(mixed.video_results).toHaveLength(3);
			expect(mixed.audiobook_results).toHaveLength(1);
			expect(mixed.playlist_results).toEqual([]);
			expect(mixed.channel_results).toEqual([]);
		}
		expect((await web("type:audiobook +mango -orchard")).audiobook_results).toMatchObject([
			{ title: "Distant Stars", progress: null },
		]);
		expect((await web('type:audiobook "distant stars"')).audiobook_results).toHaveLength(1);
		expect((await web("type:audiobook -mango")).audiobook_results).toHaveLength(0);
		expect((await web("type:audiobook")).audiobook_results).toHaveLength(1);
		const books = async (status: string) => (await web(`type:audiobook status:${status}`)).audiobook_results;
		expect(await books("new")).toHaveLength(1);
		const [book] = await database.db.select().from(schema.audiobook);
		if (!book) throw new Error("Missing test book");
		const bookId = book.id;
		const userId = users.get("search-user") ?? 0;
		await database.db.insert(schema.audiobookPart).values(
			[1, 2, 3].map((position) => ({
				bookId,
				position,
				sourcePosition: position,
				youtubeId: `part${position}`,
				status: position === 1 ? "skipped_unavailable" : "ready",
				duration: 60,
			})),
		);
		await database.db.insert(schema.audiobookProgress).values([
			{ bookId, userId, youtubeId: "part2" },
			{ bookId, userId: users.get("other-user") ?? 0, finished: true },
		]);
		expect(await books("new")).toHaveLength(1);
		expect(await books("finished")).toEqual([]);
		const mine = eq(schema.audiobookProgress.userId, userId);
		await database.db.update(schema.audiobookProgress).set({ youtubeId: "part3" }).where(mine);
		expect(await books("progress")).toHaveLength(1);
		expect(await books("new,finished")).toEqual([]);
		await database.db.update(schema.audiobookProgress).set({ finished: true }).where(mine);
		expect(await books("progress")).toEqual([]);
		expect(await books("finished")).toHaveLength(1);
	});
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
		// Django's condition alone scans: ts_rank > 0 holds for every row of a multi-word query (see shared/db/search.ts).
		// The search reads split it into reads over these expressions; a drift would silently drop the indexes.
		const checks: [string, ReturnType<typeof sql>][] = [
			[
				"video_text_fts",
				sql`select id from video where ${searchVector([video.title, video.description])} @@ ${searchQuery("mango")}`,
			],
			["video_title_trgm", sql`select id from video where ${video.title} % 'mango'`],
			["video_description_trgm", sql`select id from video where ${video.description} ilike 'mango%'`],
			["video_title_trgm_gist", sql`select id from video order by ${video.title} <-> 'mango' limit 30`],
			["channel_description_trgm", sql`select id from channel where ${channel.description} % 'mango'`],
			["channel_name_trgm_gist", sql`select id from channel order by ${channel.name} <-> 'mango' limit 30`],
			["playlist_description_trgm", sql`select id from playlist where ${playlist.description} % 'mango'`],
			["playlist_name_trgm_gist", sql`select id from playlist order by ${playlist.name} <-> 'mango' limit 30`],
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

// on a realistic library every search read is answered from the indexes, and the answer is still Django's: the
// rows and scores of Django's one query over every row (rankedMatch's matched condition), best 30 by score.
describe.skipIf(!postgresUrl)("search reads on PostgreSQL 18 with a realistic library", () => {
	const settings = postgresSettingsFromUrl(postgresUrl ?? "postgres://unused@localhost/unused");
	let database: Database;
	let client: ReturnType<typeof postgres>;
	let logged: AppDatabase;
	const statements: { query: string; params: unknown[] }[] = [];

	const WORDS = [
		"garden",
		"orchard",
		"mango",
		"river",
		"mountain",
		"kitchen",
		"bread",
		"guitar",
		"piano",
		"engine",
		"bicycle",
		"camera",
		"winter",
		"summer",
		"forest",
		"desert",
		"ocean",
		"castle",
		"market",
		"village",
		"robot",
		"rocket",
		"planet",
		"comet",
		"violin",
		"pottery",
		"weaving",
		"harbor",
		"lantern",
		"meadow",
		"tunnel",
		"bridge",
		"canyon",
		"glacier",
		"volcano",
		"island",
		"prairie",
		"lagoon",
		"tundra",
		"savanna",
	];
	const FRAGMENTS = 300_000;
	const word = (expression: string) => `(array['${WORDS.join("','")}'])[1 + (${expression}) % ${WORDS.length}]`;

	beforeAll(async () => {
		database = connectPostgres(settings);
		await resetDatabase(database);
		await migrateAtStartup(database);
		const title = (i: string) => `${word(`${i} * 7`)} || ' ' || ${word(`${i} * 13 + 3`)} || ' ' || ${word(`${i} / 3`)}`;
		const description = (i: string) =>
			`'Notes on ' || ${word(`${i} * 11 + 5`)} || ' and ' || ${word(`${i} * 17 + 1`)} || ' number ' || ${i}`;
		await database.rows(
			sql.raw(`INSERT INTO channel (id, name, description, active, subscribed, last_refresh, overrides, metadata,
				subscription_schedule, check_generation, check_policy)
				SELECT 'UC' || lpad(i::text, 22, '0'), initcap(${title("i")}) || ' Channel', ${description("i")}, true, i % 2 = 0,
					0, '{}', '{}', '{}', 0, 'auto' FROM generate_series(1, 20000) AS i`),
		);
		await database.rows(
			sql.raw(`INSERT INTO video (id, title, description, last_refresh, video_type, active, duration, media_url,
				media_size, tags, metadata, channel_id, podcast)
				SELECT 'v' || lpad(i::text, 10, '0'), initcap(${title("i")}), ${description("i")}, 0, 'videos', i % 10 <> 0, 60,
					'x.mp4', 1, '[]', '{}', 'UC' || lpad((1 + i % 20000)::text, 22, '0'), false FROM generate_series(1, 40000) AS i`),
		);
		await database.rows(
			sql.raw(`INSERT INTO playlist (id, name, description, channel_id, channel_name, active, subscribed, sort_order,
				playlist_type, last_refresh, metadata)
				SELECT 'PL' || lpad(i::text, 32, '0'), initcap(${title("i")}) || ' Mix', ${description("i")}, '', '', true,
					i % 3 = 0, 'top', 'regular', 0, '{}' FROM generate_series(1, 20000) AS i`),
		);
		// about seven subtitle fragments per video, in two languages, each a short spoken line.
		const line = (i: string) =>
			`'so the ' || ${word(`${i} * 7`)} || ' near the ' || ${word(`${i} * 13 + 3`)} || ' was ' || ${word(`${i} / 7`)} || ' ' || ${i}`;
		await database.rows(
			sql.raw(`INSERT INTO subtitle_fragment (language, source, position, start, "end", text, metadata, video_id)
				SELECT CASE WHEN i % 5 = 0 THEN 'de' ELSE 'en' END, 'auto', i / 40000, i / 40000 * 2.5, i / 40000 * 2.5 + 2,
					${line("i")}, '{}', 'v' || lpad((1 + i % 40000)::text, 10, '0') FROM generate_series(0, ${FRAGMENTS - 1}) AS i`),
		);
		await database.rows(sql`ANALYZE channel, video, playlist, subtitle_fragment`);
		client = postgres({
			host: settings.POSTGRES_HOST,
			port: settings.POSTGRES_PORT,
			database: settings.POSTGRES_DB,
			username: settings.POSTGRES_USER,
			password: settings.POSTGRES_PASSWORD,
			max: 1,
			onnotice: () => {},
		});
		logged = drizzle(client, { schema, logger: { logQuery: (query, params) => statements.push({ query, params }) } });
		// Vitest runs what beforeAll returns once the file's tests are done.
		return async () => {
			await client.end();
			await database.close();
		};
	}, 300_000);

	async function plan({ query, params }: { query: string; params: unknown[] }): Promise<string> {
		const rows = await client.unsafe(`EXPLAIN ${query}`, params as postgres.ParameterOrJSON<never>[]);
		return rows.map((row) => String(Object.values(row)[0])).join("\n");
	}

	/** Queries ranking every other document 1e-20 read the nearest rows from the GiST index; the others skip that read. */
	async function expectPartial(text: string, terms: string, index: string): Promise<void> {
		const [row] = await client`SELECT ts_rank('X'::tsvector, websearch_to_tsquery('english', ${terms})) > 0 AS gated`;
		expect(text, terms).toContain(row?.gated ? index : "One-Time Filter: false");
	}

	const QUERIES = [
		"garden",
		"Mango Orchard",
		"mango orchard sunset",
		"Orch",
		"glacer",
		"quokka zebra",
		"v0000012345",
		'"river castle" -winter',
	];

	it.each(QUERIES.map((terms) => ({ terms })))(
		"finds Django's videos for $terms from the indexes",
		async ({ terms }) => {
			for (const fuzzy of [true, false]) {
				const match = rankedMatch({ id: video.id, fields: [video.title, video.description], terms, fuzzy });
				const django = await database.db
					.select({ id: video.id, score: match.score })
					.from(video)
					.innerJoin(channel, eq(channel.id, video.channelId))
					.where(match.matched)
					.orderBy(sql`${match.score} desc`, asc(video.id))
					.limit(30);
				statements.length = 0;
				const found = await searchVideos(logged, { terms, fuzzy });
				expect(found).toEqual(django.map((row) => ({ id: row.id, score: Number(row.score) })));
				expect(statements).toHaveLength(2);
				const [indexed = "", partial = ""] = await Promise.all(statements.map(plan));
				for (const text of [indexed, partial]) expect(text, terms).not.toMatch(/Seq Scan on video\b/);
				expect(indexed).toContain("video_text_fts");
				expect(indexed).toContain("video_title_trgm");
				expect(indexed).toContain("video_description_trgm");
				await expectPartial(partial, terms, "video_title_trgm_gist");
			}
		},
	);

	it.each(QUERIES.map((terms) => ({ terms })))(
		"finds Django's channels and playlists for $terms from the indexes",
		async ({ terms }) => {
			const cases = [
				{
					table: "channel",
					search: async () =>
						(await searchChannels(logged, { terms })).map(({ row, score }) => ({ id: row.id, score })),
					match: rankedMatch({ id: channel.id, fields: [channel.name, channel.description], terms, fuzzy: true }),
					reference: (where: SQL, score: SQL) =>
						database.db
							.select({ id: channel.id, score })
							.from(channel)
							.where(where)
							.orderBy(sql`${score} desc`, asc(channel.id))
							.limit(30),
				},
				{
					table: "playlist",
					search: async () =>
						(await searchPlaylists(logged, { terms })).map(({ row, score }) => ({ id: row.id, score })),
					match: rankedMatch({ id: playlist.id, fields: [playlist.name, playlist.description], terms, fuzzy: true }),
					reference: (where: SQL, score: SQL) =>
						database.db
							.select({ id: playlist.id, score })
							.from(playlist)
							.where(where)
							.orderBy(sql`${score} desc`, asc(playlist.id))
							.limit(30),
				},
			];
			for (const { table, search, match, reference } of cases) {
				const django = await reference(match.matched, match.score);
				statements.length = 0;
				expect(await search()).toEqual(django.map((row) => ({ id: row.id, score: Number(row.score) })));
				expect(statements).toHaveLength(2);
				const [indexed = "", partial = ""] = await Promise.all(statements.map(plan));
				for (const text of [indexed, partial])
					expect(text, `${table} ${terms}`).not.toMatch(new RegExp(`Seq Scan on ${table}\\b`));
				expect(indexed).toContain(`${table}_text_fts`);
				expect(indexed).toContain(`${table}_description_trgm`);
				await expectPartial(partial, terms, `${table}_name_trgm_gist`);
			}
		},
	);
	it.each(
		[...QUERIES, "12345", "Orchard Num"].flatMap((terms) => [
			{ terms, lang: "" },
			{ terms, lang: "DE" },
		]),
	)("finds Django's subtitle fragments for $terms (lang $lang) from the indexes", async ({ terms, lang }) => {
		// Django's _search_subtitles over every row: a rank above 0 or text__icontains, best 30.
		const rank = searchRank([subtitleFragment.text], terms);
		const django = await database.db
			.select({
				id: sql<string>`${subtitleFragment.videoId} || '-' || ${subtitleFragment.language} || '-' || ${subtitleFragment.position}`,
				score: rank,
			})
			.from(subtitleFragment)
			.innerJoin(video, eq(video.id, subtitleFragment.videoId))
			.innerJoin(channel, eq(channel.id, video.channelId))
			.where(
				sql`(${rank} > 0 or ${icontains(subtitleFragment.text, terms)})${lang ? sql` and ${iexact(subtitleFragment.language, lang)}` : sql``}`,
			)
			.orderBy(
				sql`${rank} desc`,
				asc(subtitleFragment.videoId),
				asc(subtitleFragment.language),
				asc(subtitleFragment.position),
			)
			.limit(30);
		statements.length = 0;
		const found = await searchSubtitles(logged, { terms, filters: lang ? { lang } : {} });
		expect(found.map((row) => ({ id: row.subtitle_fragment_id, score: row._score }))).toEqual(
			django.map((row) => ({ id: row.id, score: Number(row.score) || 1 })),
		);
		expect(statements).toHaveLength(1);
		const text = await plan(statements[0] ?? { query: "", params: [] });
		expect(text, terms).not.toMatch(/Seq Scan on subtitle_fragment\b/);
		expect(text, terms).toContain("subtitle_text_fts");
		expect(text, terms).toContain("subtitle_text_upper_trgm");
		// A language filter lets the planner walk another index of the same order; both read only what they return.
		if (!lang) await expectPartial(text, terms, "subtitle_fragment_order_idx");
	});

	it("lists subtitle fragments without terms in index order", async () => {
		statements.length = 0;
		const found = await searchSubtitles(logged, { terms: "" });
		expect(found).toHaveLength(30);
		expect(found.map((row) => row.subtitle_fragment_id).slice(0, 3)).toEqual([
			"v0000000001-de-0",
			"v0000000001-de-1",
			"v0000000001-de-2",
		]);
		const text = await plan(statements[0] ?? { query: "", params: [] });
		expect(text).not.toMatch(/Seq Scan on subtitle_fragment\b/);
		expect(text).toContain("subtitle_fragment_order_idx");
	});
});
