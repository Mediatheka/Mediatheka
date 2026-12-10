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
type Preview = { complete: boolean; rows: unknown[] };
let preview: (as?: string, pattern?: string) => Promise<Response>;
let apply: (channelId: string, body: unknown, as?: string) => Promise<Response>;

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
	preview = async (as = "admin", pattern = "") =>
		app.request(`/api/channel/${CH}/title-filter/titles/`, {
			method: "POST",
			headers: { "x-user": as, "Content-Type": "application/json" },
			body: JSON.stringify({ pattern }),
		});
	apply = async (channelId, body, as = "admin") =>
		app.request(`/api/channel/${channelId}/title-filter/apply/`, {
			method: "POST",
			headers: { "x-user": as, "Content-Type": "application/json" },
			body: JSON.stringify(body),
		});
	await addChannel(CH, { auto_ignore_filter: pattern });
	await addChannel(OTHER, {});
	await addVideo(BOAT, CH, "My new Boat");
	await addVideo(FISH, CH, "Spearfishing trip");
	await addVideo(BIKE, CH, "Best motorcycle helmet");
	await addVideo(FOREIGN, OTHER, "A boat on another channel");
});

describe("previewing channel titles", () => {
	it("reads the archive and queue together and counts overlapping IDs once", async () => {
		await database.rows(sql`
			INSERT INTO download (id, channel_id, title, status, video_type, timestamp, metadata) VALUES
			(${BOAT}, ${CH}, 'Superseded title', 'pending', 'videos', 1, '{}'),
			('ignored', ${CH}, 'Old upload', 'ignore', 'videos', 1, '{"ignore_reason":"rolling_window","published":"2026-01-01"}'),
			('new', ${CH}, 'Fresh upload', 'pending', 'videos', 1, '{}'),
			('other', ${OTHER}, 'Foreign title', 'ignore', 'videos', 1, '{}')
		`);
		const response = await preview("admin", "(?ix) boat | 東京");
		expect(response.status).toBe(200);
		const body = (await response.json()) as Preview;
		expect(body.complete).toBe(true);
		expect(body.rows).toHaveLength(5);
		expect(body.rows).toEqual(
			expect.arrayContaining([
				{ id: BOAT, match: [7, 11], title: "My new Boat", status: "archived", published: null, ignore_reason: null },
				{
					id: "ignored",
					match: null,
					title: "Old upload",
					status: "ignore",
					published: "2026-01-01",
					ignore_reason: "rolling_window",
				},
				{ id: "new", match: null, title: "Fresh upload", status: "pending", published: null, ignore_reason: null },
			]),
		);
		expect((await preview("viewer")).status).toBe(403);
	});

	it("marks exactly 10000 titles complete and an extra upload incomplete", async () => {
		await database.rows(sql`
			INSERT INTO download (id, channel_id, title, status, video_type, timestamp, metadata)
			SELECT 'q' || i, ${CH}, 'Extra', 'pending', 'videos', 1, '{}' FROM generate_series(1, 9997) AS i
		`);
		const full = (await (await preview()).json()) as Preview;
		expect(full.complete).toBe(true);
		expect(full.rows).toHaveLength(10000);
		await addVideo("newupload", CH, "New upload");
		const truncated = (await (await preview()).json()) as Preview;
		expect(truncated.complete).toBe(false);
		expect(truncated.rows).toHaveLength(10000);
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
