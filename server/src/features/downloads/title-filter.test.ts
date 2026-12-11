import { access, mkdir, mkdtemp, rmdir, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sql } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../../app.ts";
import type { Database } from "../../shared/db/client.ts";
import { createPgliteDatabase } from "../../shared/db/pglite.ts";
import { channel, video } from "../../shared/db/schema/index.ts";
import { migrateAtStartup } from "../../shared/db/startup.ts";
import type { Authenticate } from "../../shared/middleware/auth.ts";
import { recoverTitleFilterFiles } from "./title-filter-files.ts";

const CH = `UC${"a".repeat(22)}`;
const OTHER = `UC${"b".repeat(22)}`;
const BOAT = "boatvideo01";
const FISH = "fishvideo01";
const BIKE = "bikevideo01";
const FOREIGN = "foreignvid1";

const pattern = "(?ix) boat\\w* | fish\\w*  # water";
const titles: Record<string, string> = {
	[BOAT]: "My new Boat",
	[FISH]: "Spearfishing trip",
	[BIKE]: "Best motorcycle helmet",
	[FOREIGN]: "A boat on another channel",
};
const confirmed = (...ids: string[]) => ({ pattern, videos: ids.map((id) => ({ id, title: titles[id] ?? "Boat" })) });

let database: Database;
let mediaDir: string;
type Preview = {
	rows: { id: string; channel_name: string | null; match: [number, number] | null }[];
	page: number;
	page_size: number;
	found: number;
	total: number;
	matches: number;
	archived_matches: number;
	channels: number;
	matching_channels: number;
	targets?: { id: string; title: string; published: string | null; channel_name: string | null }[];
};
let preview: (as?: string, pattern?: string, more?: Record<string, unknown>) => Promise<Response>;
let previewAll: (body: Record<string, unknown>, as?: string) => Promise<Response>;
let apply: (channelId: string, body: unknown, as?: string) => Promise<Response>;
let applyAll: (body: unknown, as?: string) => Promise<Response>;
const setGlobal = (value: string | null) =>
	database.rows(sql`
		INSERT INTO app_settings (id, sections) VALUES (1, ${JSON.stringify({ downloads: { title_filter: value } })}::jsonb)
		ON CONFLICT (id) DO UPDATE SET sections = EXCLUDED.sections
	`);

async function addChannel(id: string, overrides: Record<string, unknown>) {
	await database.db.insert(channel).values({
		id,
		name: "Alpha",
		description: "",
		active: true,
		subscribed: true,
		lastRefresh: 0,
		overrides,
		metadata: {},
		subscriptionSchedule: {},
		checkGeneration: 0,
		checkPolicy: "inherit",
	});
}

async function addVideo(id: string, channelId: string, title: string) {
	await database.db.insert(video).values({
		id,
		channelId,
		title,
		lastRefresh: 0,
		videoType: "videos",
		active: true,
		duration: 100,
		mediaUrl: `${channelId}/${id}.mp4`,
		mediaSize: 10,
		tags: [],
		metadata: { streams: [] },
		podcast: false,
	});
	await mkdir(join(mediaDir, channelId), { recursive: true });
	await writeFile(join(mediaDir, channelId, `${id}.mp4`), "video");
}

const exists = (channelId: string, id: string) =>
	access(join(mediaDir, channelId, `${id}.mp4`)).then(
		() => true,
		() => false,
	);
const videoIds = async () => (await database.rows(sql`SELECT id FROM video ORDER BY id`)).map((row) => String(row.id));
const ignored = async () =>
	(await database.rows(sql`SELECT id, status, metadata->>'ignore_reason' AS reason FROM download ORDER BY id`)).map(
		(row) => [row.id, row.status, row.reason],
	);

beforeEach(async () => {
	database = await createPgliteDatabase();
	await migrateAtStartup(database);
	mediaDir = await mkdtemp(join(tmpdir(), "title-filter-"));
	const authenticate: Authenticate = async (c) => {
		const who = c.req.header("x-user");
		if (who === "admin") return { userId: 1, isAdmin: true };
		if (who === "viewer") return { userId: 2, isAdmin: false };
		return { failure: "missing" };
	};
	const app = createApp({
		build: { version: "local", revision: "unknown" },
		start: "s1",
		authenticate,
		downloads: { database, enqueue: async () => "task-1", mediaDir },
	});
	const post = (path: string, body: unknown, as: string) =>
		app.request(path, {
			method: "POST",
			headers: { "x-user": as, "Content-Type": "application/json" },
			body: JSON.stringify(body),
		});
	preview = async (as = "admin", pattern = "", more = {}) =>
		post(`/api/channel/${CH}/title-filter/titles/`, { pattern, ...more }, as);
	previewAll = async (body, as = "admin") => post("/api/title-filter/titles/", body, as);
	apply = async (channelId, body, as = "admin") => post(`/api/channel/${channelId}/title-filter/apply/`, body, as);
	applyAll = async (body, as = "admin") => post("/api/title-filter/apply/", body, as);
	await addChannel(CH, { auto_ignore_filter: pattern });
	await addChannel(OTHER, {});
	await addVideo(BOAT, CH, "My new Boat");
	await addVideo(FISH, CH, "Spearfishing trip");
	await addVideo(BIKE, CH, "Best motorcycle helmet");
	await addVideo(FOREIGN, OTHER, "A boat on another channel");
});

describe("previewing channel titles", () => {
	const queue = () =>
		database.rows(sql`
			INSERT INTO download (id, channel_id, title, status, video_type, timestamp, metadata) VALUES
			(${BOAT}, ${CH}, 'Superseded title', 'pending', 'videos', 1, '{}'),
			('ignored', ${CH}, 'Old upload', 'ignore', 'videos', 1, '{"ignore_reason":"rolling_window","published":"2026-01-01"}'),
			('new', ${CH}, 'Fresh upload', 'pending', 'videos', 1, '{"published":1767312000}'),
			('other', ${OTHER}, 'Foreign title', 'ignore', 'videos', 1, '{}'),
			('orphan', 'UCnotindexed', 'Boat of a stranger', 'ignore', 'videos', 1, '{"channel_name":"Stranger"}')
		`);

	it("reads the archive and queue together and counts overlapping IDs once", async () => {
		await queue();
		const response = await preview("admin", "(?ix) boat | 東京");
		expect(response.status).toBe(200);
		const body = (await response.json()) as Preview;
		expect(body).toMatchObject({ page: 1, page_size: 50, found: 5, total: 5, matches: 1, archived_matches: 1 });
		expect(body).toMatchObject({ channels: 1, matching_channels: 1 });
		expect(body).not.toHaveProperty("targets");
		const channelOf = { channel_id: CH, channel_name: "Alpha", channel_indexed: true };
		// Newest first, a date and Unix seconds alike; undated rows follow by ID.
		expect(body.rows).toEqual([
			{
				id: "new",
				match: null,
				title: "Fresh upload",
				status: "pending",
				published: "2026-01-02",
				ignore_reason: null,
				...channelOf,
			},
			{
				id: "ignored",
				match: null,
				title: "Old upload",
				status: "ignore",
				published: "2026-01-01",
				ignore_reason: "rolling_window",
				...channelOf,
			},
			{
				id: BIKE,
				match: null,
				title: titles[BIKE],
				status: "archived",
				published: null,
				ignore_reason: null,
				...channelOf,
			},
			{
				id: BOAT,
				match: [7, 11],
				title: "My new Boat",
				status: "archived",
				published: null,
				ignore_reason: null,
				...channelOf,
			},
			{
				id: FISH,
				match: null,
				title: titles[FISH],
				status: "archived",
				published: null,
				ignore_reason: null,
				...channelOf,
			},
		]);
		expect((await preview("viewer")).status).toBe(403);
		expect((await preview("admin", "(")).status).toBe(400);
		expect((await preview("admin", "", { page: 0 })).status).toBe(400);
	});

	it("searches titles of the channel only, while the match counts keep covering the channel", async () => {
		await queue();
		const body = (await (await preview("admin", pattern, { search: "  UPLOAD " })).json()) as Preview;
		expect(body.rows.map((row) => row.id)).toEqual(["new", "ignored"]);
		expect(body).toMatchObject({ found: 2, total: 5, matches: 2, archived_matches: 2 });
		// The channel's own name finds nothing: every row would match it.
		expect(((await (await preview("admin", pattern, { search: "alpha" })).json()) as Preview).found).toBe(0);
		const only = (await (await preview("admin", pattern, { only_matching: true, targets: true })).json()) as Preview;
		expect(only.rows.map((row) => row.id)).toEqual([BOAT, FISH]);
		expect(only.found).toBe(2);
		expect(only.targets).toEqual([
			{ id: BOAT, title: titles[BOAT], published: null, channel_name: "Alpha" },
			{ id: FISH, title: titles[FISH], published: null, channel_name: "Alpha" },
		]);
	});

	it("pages a large channel and counts all of it", async () => {
		await database.rows(sql`
			INSERT INTO download (id, channel_id, title, status, video_type, timestamp, metadata)
			SELECT 'q' || lpad(i::text, 5, '0'), ${CH}, 'Extra boat ' || i, 'pending', 'videos', 1, '{}'
			FROM generate_series(1, 10100) AS i
		`);
		const first = (await (await preview("admin", "(?i)boat")).json()) as Preview;
		expect(first.rows).toHaveLength(50);
		expect(first).toMatchObject({ page: 1, found: 10103, total: 10103, matches: 10101, archived_matches: 1 });
		const third = (await (await preview("admin", "(?i)boat", { page: 3, search: "extra" })).json()) as Preview;
		expect(third.rows[0]?.id).toBe("q00101");
		expect(third).toMatchObject({ page: 3, found: 10100 });
		// A page past the end answers the last one, so a shrinking result never shows an empty list.
		const last = (await (await preview("admin", "(?i)boat", { page: 999 })).json()) as Preview;
		expect(last.page).toBe(203);
		expect(last.rows).toHaveLength(3);
	});
});

describe("previewing titles without a pattern", () => {
	it("pages, searches and counts in the database, in the order a pattern shows", async () => {
		await database.rows(sql`
			INSERT INTO download (id, channel_id, title, status, video_type, timestamp, metadata)
			SELECT 'q' || lpad(i::text, 5, '0'), ${CH}, 'Extra boat ' || i, 'pending', 'videos', 1,
				jsonb_build_object('published', CASE i % 3 WHEN 0 THEN to_jsonb(1767312000 + i * 86400) WHEN 1 THEN to_jsonb('2025-05-0' || (i % 9 + 1)) END)
			FROM generate_series(1, 200) AS i
		`);
		const ids = (body: Preview) => body.rows.map((row) => row.id);
		const none = (await (await preview("admin", "", { page: 3 })).json()) as Preview;
		expect(none).toMatchObject({ page: 3, page_size: 50, found: 203, total: 203, matches: 0, archived_matches: 0 });
		expect(none).toMatchObject({ channels: 1, matching_channels: 0 });
		expect(none.rows).toHaveLength(50);
		expect(none.rows.every((row) => row.match === null)).toBe(true);
		// A pattern that matches nothing reads the whole channel; both must show the same rows on every page.
		for (const page of [1, 2, 3, 4, 5]) {
			const paged = (await (await preview("admin", "", { page })).json()) as Preview;
			const matched = (await (await preview("admin", "no such title", { page })).json()) as Preview;
			expect(ids(paged)).toEqual(ids(matched));
			expect(paged.rows).toEqual(matched.rows);
		}
		expect(((await (await preview("admin", "", { page: 99 })).json()) as Preview).page).toBe(5);
		const searched = (await (await preview("admin", "", { search: " BOAT 19 " })).json()) as Preview;
		expect(searched).toMatchObject({ found: 11, total: 203 });
		expect(searched.rows).toHaveLength(11);
		expect(((await (await preview("admin", "", { search: "100%" })).json()) as Preview).found).toBe(0);
		expect(((await (await preview("admin", "", { search: "alpha" })).json()) as Preview).found).toBe(0);
		const only = (await (await preview("admin", "", { only_matching: true, targets: true })).json()) as Preview;
		expect(only).toMatchObject({ found: 0, rows: [], targets: [], total: 203 });
		await database.rows(sql`UPDATE channel SET name = 'Bravo' WHERE id = ${OTHER}`);
		const all = (await (await previewAll({ pattern: "", search: "ALPHA" })).json()) as Preview;
		expect(all).toMatchObject({ found: 203, total: 204, channels: 2 });
	});
});

describe("previewing the titles of all channels", () => {
	it("marks every channel's titles and searches titles and channel names", async () => {
		await database.rows(sql`UPDATE channel SET name = 'Bravo' WHERE id = ${OTHER}`);
		await database.rows(sql`
			INSERT INTO download (id, channel_id, title, status, video_type, timestamp, metadata) VALUES
			('orphan', 'UCnotindexed', 'Boat of a stranger', 'ignore', 'videos', 1, '{"channel_name":"Stranger","ignore_reason":"global_title_filter"}')
		`);
		const all = (await (await previewAll({ pattern: "(?i)boat", targets: true })).json()) as Preview;
		expect(all).toMatchObject({
			found: 5,
			total: 5,
			matches: 3,
			archived_matches: 2,
			channels: 3,
			matching_channels: 3,
		});
		expect(all.targets?.map((target) => [target.id, target.channel_name])).toEqual([
			[BOAT, "Alpha"],
			[FOREIGN, "Bravo"],
		]);
		expect(all.rows.find((row) => row.id === "orphan")).toMatchObject({
			channel_id: "UCnotindexed",
			channel_name: "Stranger",
			channel_indexed: false,
			ignore_reason: "global_title_filter",
		});
		const byChannel = (await (await previewAll({ pattern: "(?i)boat", search: "BRAVO" })).json()) as Preview;
		expect(byChannel.rows.map((row) => row.id)).toEqual([FOREIGN]);
		expect(byChannel).toMatchObject({ found: 1, total: 5, matches: 3, archived_matches: 2 });
		const byTitle = (await (await previewAll({ pattern: "", search: "stranger" })).json()) as Preview;
		expect(byTitle.rows.map((row) => row.id)).toEqual(["orphan"]);
		expect((await previewAll({ pattern: "" }, "viewer")).status).toBe(403);
		expect((await previewAll({})).status).toBe(400);
	});

	it("lists an archived video once when a queue row without a channel ID has the same video ID", async () => {
		// A members-only row found without its channel; the video was archived all the same.
		await database.rows(sql`
			INSERT INTO download (id, channel_id, title, status, video_type, timestamp, metadata) VALUES
			(${BOAT}, '', 'My new Boat', 'ignore', 'videos', 1, '{"ignore_reason":"members_only"}')
		`);
		for (const pattern of ["(?i)boat", ""]) {
			const all = (await (await previewAll({ pattern, targets: true })).json()) as Preview & {
				rows: { status: string; channel_id: string }[];
			};
			expect(all.rows.filter((row) => row.id === BOAT)).toMatchObject([{ status: "archived", channel_id: CH }]);
			expect(all).toMatchObject({ found: 4, total: 4, channels: 2 });
			if (pattern) {
				expect(all).toMatchObject({ matches: 2, archived_matches: 2, matching_channels: 2 });
				expect(all.targets?.map((target) => target.id)).toEqual([BOAT, FOREIGN]);
			}
		}
		// One channel's page is unchanged: the row without a channel ID is not in any channel.
		expect(((await (await preview("admin", "(?i)boat")).json()) as Preview).total).toBe(3);
	});

	it("names a search that is too long apart from the pattern", async () => {
		expect((await previewAll({ pattern: "(?i)boat", search: "x".repeat(200) })).status).toBe(200);
		const long = await previewAll({ pattern: "(?i)boat", search: "x".repeat(201) });
		expect([long.status, await long.json()]).toEqual([400, { error: "Invalid search: at most 200 characters." }]);
		const channelLong = await preview("admin", "(?i)boat", { search: "x".repeat(201) });
		expect([channelLong.status, await channelLong.json()]).toEqual([
			400,
			{ error: "Invalid search: at most 200 characters." },
		]);
		expect(await (await previewAll({ search: "x".repeat(201) })).json()).toEqual({
			error: "pattern must be a string; search, page, only_matching and targets are optional",
		});
	});
});

describe("applying the global title filter to archived videos", () => {
	const boats = { pattern: "(?i)boat", videos: [BOAT, FOREIGN].map((id) => ({ id, title: titles[id] })) };

	it("deletes the named matches of every channel and ignores them with the global reason", async () => {
		await setGlobal("(?i)boat");
		const response = await applyAll(boats);
		expect([response.status, await response.json()]).toEqual([200, { deleted: 2 }]);
		expect(await videoIds()).toEqual([BIKE, FISH]);
		expect(await ignored()).toEqual([
			[BOAT, "ignore", "global_title_filter"],
			[FOREIGN, "ignore", "global_title_filter"],
		]);
		expect([await exists(CH, BOAT), await exists(OTHER, FOREIGN), await exists(CH, FISH)]).toEqual([
			false,
			false,
			true,
		]);
	});

	it("refuses without a stored filter, a named video that does not match, and other accounts", async () => {
		expect((await applyAll(boats)).status).toBe(400);
		await setGlobal("(?i)boat");
		const stray = await applyAll({ pattern: "(?i)boat", videos: [...boats.videos, { id: BIKE, title: titles[BIKE] }] });
		expect([stray.status, await stray.json()]).toEqual([
			400,
			{ error: "videos are not archived or do not match the global title filter", video_ids: [BIKE] },
		]);
		expect((await applyAll(boats, "viewer")).status).toBe(403);
		expect(await videoIds()).toEqual([BIKE, BOAT, FISH, FOREIGN]);
		expect(await ignored()).toEqual([]);
	});

	it("skips everything when another pattern was confirmed, and a video renamed meanwhile", async () => {
		await setGlobal("boat");
		expect(await (await applyAll(boats)).json()).toEqual({ deleted: 0, skipped: [BOAT, FOREIGN] });
		await setGlobal("(?i)boat");
		await database.rows(sql`UPDATE video SET title = 'Another boat' WHERE id = ${BOAT}`);
		expect(await (await applyAll(boats)).json()).toEqual({ deleted: 1, skipped: [BOAT] });
		expect(await videoIds()).toEqual([BIKE, BOAT, FISH]);
	});

	it("spares the file if the global filter changes before the deletion transaction", async () => {
		await setGlobal("(?i)boat");
		const transaction = database.transaction.bind(database);
		let changed = false;
		database.transaction = async (work) => {
			if (!changed) {
				changed = true;
				await setGlobal("fish");
			}
			return transaction(work);
		};
		const response = await applyAll({ pattern: "(?i)boat", videos: [{ id: BOAT, title: titles[BOAT] }] });
		expect([response.status, await response.json()]).toEqual([200, { deleted: 0, skipped: [BOAT] }]);
		expect(await exists(CH, BOAT)).toBe(true);
		expect(await ignored()).toEqual([]);
	});

	it("leaves the channel's own filter and its reason alone", async () => {
		await setGlobal("(?i)boat");
		expect(await (await apply(CH, confirmed(FISH))).json()).toEqual({ deleted: 1 });
		expect(await ignored()).toEqual([[FISH, "ignore", "title_filter"]]);
	});
});

describe("applying a channel's title filter to archived videos", () => {
	it("uses Unicode word classes for destructive decisions", async () => {
		await database.rows(
			sql`UPDATE channel SET overrides = ${JSON.stringify({ auto_ignore_filter: "^\\W+$" })}::jsonb WHERE id = ${CH}`,
		);
		await database.rows(sql`UPDATE video SET title = '東京' WHERE id = ${BOAT}`);
		expect((await apply(CH, { pattern: "^\\W+$", videos: [{ id: BOAT, title: "東京" }] })).status).toBe(400);
		expect(await exists(CH, BOAT)).toBe(true);
		expect(await ignored()).toEqual([]);
	});

	it.each(["title", "filter"])("spares the file if the %s changes before the deletion transaction", async (change) => {
		const transaction = database.transaction.bind(database);
		let changed = false;
		database.transaction = async (work) => {
			if (!changed) {
				changed = true;
				if (change === "title") await database.rows(sql`UPDATE video SET title = 'Road trip' WHERE id = ${BOAT}`);
				else await database.rows(sql`UPDATE channel SET overrides = '{"auto_ignore_filter":"fish"}' WHERE id = ${CH}`);
			}
			return transaction(work);
		};
		const response = await apply(CH, confirmed(BOAT));
		expect([response.status, await response.json()]).toEqual([200, { deleted: 0, skipped: [BOAT] }]);
		expect(await exists(CH, BOAT)).toBe(true);
		expect(await ignored()).toEqual([]);
		expect(await videoIds()).toContain(BOAT);
	});

	it("deletes the named matching videos with their files and ignores them with the filter's reason", async () => {
		const response = await apply(CH, confirmed(BOAT, FISH));
		expect([response.status, await response.json()]).toEqual([200, { deleted: 2 }]);
		expect(await videoIds()).toEqual([BIKE, FOREIGN]);
		expect(await ignored()).toEqual([
			[BOAT, "ignore", "title_filter"],
			[FISH, "ignore", "title_filter"],
		]);
		expect([await exists(CH, BOAT), await exists(CH, FISH), await exists(CH, BIKE)]).toEqual([false, false, true]);
	});

	it("turns an existing rolling-window ignore into a title-filter one, and leaves a user's ignore", async () => {
		const ignore = (id: string, metadata: Record<string, unknown>) =>
			database.rows(sql`
				INSERT INTO download (id, channel_id, title, status, video_type, timestamp, metadata)
				VALUES (${id}, ${CH}, 'x', 'ignore', 'videos', 1, ${JSON.stringify(metadata)}::jsonb)
			`);
		await ignore(BOAT, { ignore_reason: "rolling_window" });
		await ignore(FISH, {});
		expect((await apply(CH, confirmed(BOAT, FISH))).status).toBe(200);
		expect(await ignored()).toEqual([
			[BOAT, "ignore", "title_filter"],
			[FISH, "ignore", null],
		]);
		expect(await videoIds()).toEqual([BIKE, FOREIGN]);
	});

	it("spares a renamed video even when its new title still matches the confirmed pattern", async () => {
		const batch = confirmed(BOAT, FISH);
		await database.rows(sql`UPDATE video SET title = 'Another boat' WHERE id = ${BOAT}`);
		const result = await apply(CH, batch);
		expect([result.status, await result.json()]).toEqual([200, { deleted: 1, skipped: [BOAT] }]);
		expect(await exists(CH, BOAT)).toBe(true);
		expect(await exists(CH, FISH)).toBe(false);
	});

	it("keeps a later batch when a newly stored pattern also matches its confirmed title", async () => {
		const first = confirmed(BOAT);
		const second = confirmed(FISH);
		expect(await (await apply(CH, first)).json()).toEqual({ deleted: 1 });
		await database.rows(sql`UPDATE channel SET overrides = '{"auto_ignore_filter":"fish"}' WHERE id = ${CH}`);
		expect(await (await apply(CH, second)).json()).toEqual({ deleted: 0, skipped: [FISH] });
		expect(await exists(CH, FISH)).toBe(true);
	});

	it("deletes only what was named, also when more videos match", async () => {
		expect((await apply(CH, confirmed(BOAT))).status).toBe(200);
		expect(await videoIds()).toEqual([BIKE, FISH, FOREIGN]);
	});

	it("restores the media and sidecars when the database rolls back after the file operations", async () => {
		const subtitle = `${CH}/${BOAT}.en.vtt`;
		await writeFile(join(mediaDir, subtitle), "WEBVTT");
		await database.rows(
			sql`UPDATE video SET metadata = ${JSON.stringify({ subtitles: [{ media_url: subtitle }] })}::jsonb WHERE id = ${BOAT}`,
		);
		await database.rows(sql`
			CREATE FUNCTION reject_delete() RETURNS trigger LANGUAGE plpgsql AS
			$$ BEGIN RAISE EXCEPTION 'injected commit failure'; END; $$
		`);
		await database.rows(sql`
			CREATE CONSTRAINT TRIGGER fail_at_commit AFTER DELETE ON video DEFERRABLE INITIALLY DEFERRED
			FOR EACH ROW EXECUTE FUNCTION reject_delete()
		`);
		expect((await apply(CH, confirmed(BOAT))).status).toBe(500);
		expect(await videoIds()).toContain(BOAT);
		expect(await ignored()).toEqual([]);
		expect(await exists(CH, BOAT)).toBe(true);
		await access(join(mediaDir, subtitle));
	});

	it("rolls back the ignore and allows a retry when removing the media fails", async () => {
		const path = join(mediaDir, CH, `${BOAT}.mp4`);
		await unlink(path);
		await mkdir(path);
		expect((await apply(CH, confirmed(BOAT))).status).toBe(500);
		expect(await videoIds()).toContain(BOAT);
		expect(await ignored()).toEqual([]);
		await rmdir(path);
		await writeFile(path, "video");
		expect((await apply(CH, confirmed(BOAT))).status).toBe(200);
		expect(await exists(CH, BOAT)).toBe(false);
		expect(await ignored()).toEqual([[BOAT, "ignore", "title_filter"]]);
	});

	it("reports earlier commits when a later video's file cannot be staged", async () => {
		const path = join(mediaDir, CH, `${FISH}.mp4`);
		await unlink(path);
		await mkdir(path);
		const response = await apply(CH, confirmed(BOAT, FISH));
		expect(response.status).toBe(500);
		expect(await response.json()).toMatchObject({ deleted: 1, stopped_at: FISH });
		expect(await exists(CH, BOAT)).toBe(false);
		expect(await videoIds()).toContain(FISH);
	});

	it.each([true, false])("recovers staged files after a lost connection (committed=%s)", async (committed) => {
		const transaction = database.transaction.bind(database);
		let disconnected = false;
		database.transaction = async (work) => {
			if (disconnected) throw new Error("connection down during recovery");
			disconnected = true;
			await transaction(async (tx) => {
				await work(tx);
				if (!committed) throw new Error("lost connection before commit");
			});
			throw new Error("lost commit response");
		};
		expect((await apply(CH, confirmed(BOAT))).status).toBe(500);
		expect(await exists(CH, BOAT)).toBe(false);
		database.transaction = transaction;
		await recoverTitleFilterFiles(database, mediaDir);
		await recoverTitleFilterFiles(database, mediaDir);
		expect(await exists(CH, BOAT)).toBe(!committed);
		expect((await videoIds()).includes(BOAT)).toBe(!committed);
		expect(await ignored()).toEqual(committed ? [[BOAT, "ignore", "title_filter"]] : []);
		expect(await database.rows(sql`SELECT key FROM runtime_value WHERE key LIKE 'title-filter-files:%'`)).toEqual([]);
	});

	it("allows only one concurrent apply to delete the same file", async () => {
		const applyBoat = async () => (await (await apply(CH, confirmed(BOAT))).json()) as { deleted?: number };
		const results = await Promise.all([applyBoat(), applyBoat()]);
		expect(results.reduce((sum, result) => sum + (result.deleted ?? 0), 0)).toBe(1);
		expect(await exists(CH, BOAT)).toBe(false);
		expect(await ignored()).toEqual([[BOAT, "ignore", "title_filter"]]);
	});

	it("deletes nothing when one named video does not match or is not of the channel", async () => {
		for (const stray of [BIKE, FOREIGN, "unknownvid1"]) {
			const response = await apply(CH, confirmed(BOAT, stray));
			expect([response.status, await response.json()]).toEqual([
				400,
				{ error: "videos are not of this channel or do not match its title filter", video_ids: [stray] },
			]);
		}
		expect(await videoIds()).toEqual([BIKE, BOAT, FISH, FOREIGN]);
		expect(await ignored()).toEqual([]);
		expect(await exists(CH, BOAT)).toBe(true);
	});

	it("refuses a channel without a filter, an unknown channel and a malformed list", async () => {
		expect((await apply(OTHER, confirmed(FOREIGN))).status).toBe(400);
		expect((await apply(`UC${"z".repeat(22)}`, confirmed(BOAT))).status).toBe(404);
		for (const body of [
			{},
			{ video_ids: [BOAT] },
			{ pattern: "", videos: confirmed(BOAT).videos },
			{ pattern, videos: [{ id: BOAT }] },
			{ pattern, videos: [] },
			confirmed(BOAT, BOAT),
		]) {
			expect((await apply(CH, body)).status).toBe(400);
		}
		expect(await videoIds()).toEqual([BIKE, BOAT, FISH, FOREIGN]);
	});

	it("is for administrators only", async () => {
		expect((await apply(CH, confirmed(BOAT), "viewer")).status).toBe(403);
		expect(await videoIds()).toEqual([BIKE, BOAT, FISH, FOREIGN]);
	});
});
