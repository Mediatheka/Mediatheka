import { readFileSync } from "node:fs";
import { join } from "node:path";
import { sql } from "drizzle-orm";
import { readMigrationFiles } from "drizzle-orm/migrator";
import { expect, it } from "vitest";
import { createStorage } from "../storage/index.ts";
import { MIGRATIONS } from "./client.ts";
import { createPgliteDatabase } from "./pglite.ts";

const journal = JSON.parse(readFileSync(join(MIGRATIONS.migrationsFolder, "meta", "_journal.json"), "utf8")) as {
	entries: { tag: string; when: number }[];
};
const SOURCES = journal.entries.find((entry) => entry.tag === "0017_sources")?.when;

const CHANNEL = `UC${"m".repeat(22)}`;
const VIDEO = "jNQXAC9IVRw";
const QUEUED = "queuedVid01";

it("0017 marks the existing channels, videos and downloads as YouTube's and keeps their IDs and files", async () => {
	const database = await createPgliteDatabase();
	try {
		const migrations = readMigrationFiles(MIGRATIONS);
		const at = migrations.findIndex((migration) => migration.folderMillis === SOURCES);
		expect(at).toBeGreaterThan(0);
		const run = async (migration: (typeof migrations)[number]) => {
			for (const statement of migration.sql) await database.rows(sql.raw(statement));
		};
		for (const migration of migrations.slice(0, at)) await run(migration);
		// A library as the server kept it before sources: YouTube IDs, <channel_id>/<video_id>.mp4.
		await database.rows(sql`
			INSERT INTO channel (id, name, active, subscribed, last_refresh, overrides, metadata, subscription_schedule,
				check_generation, check_policy)
			VALUES (${CHANNEL}, 'Channel', true, true, 0, '{}', '{}', '{}', 0, 'inherit')
		`);
		await database.rows(sql`
			INSERT INTO video (id, title, last_refresh, video_type, active, duration, media_url, media_size, tags, metadata,
				channel_id, podcast)
			VALUES (${VIDEO}, 'Video', 0, 'videos', true, 1, ${`${CHANNEL}/${VIDEO}.mp4`}, 1, '[]', '{}', ${CHANNEL}, false)
		`);
		await database.rows(sql`
			INSERT INTO download (id, channel_id, title, status, video_type, timestamp, metadata)
			VALUES (${QUEUED}, ${CHANNEL}, 'Queued', 'pending', 'videos', 0, '{}')
		`);
		for (const migration of migrations.slice(at)) await run(migration);

		expect(
			await database.rows(sql`
				SELECT 'channel' AS kind, id, source, NULL AS media_url FROM channel
				UNION ALL SELECT 'video', id, source, media_url FROM video
				UNION ALL SELECT 'download', id, source, NULL FROM download
				ORDER BY 1
			`),
		).toEqual([
			{ kind: "channel", id: CHANNEL, source: "youtube", media_url: null },
			{ kind: "download", id: QUEUED, source: "youtube", media_url: null },
			{ kind: "video", id: VIDEO, source: "youtube", media_url: `${CHANNEL}/${VIDEO}.mp4` },
		]);
		const mediaDir = "/srv/media";
		const storage = createStorage({ mediaDir, cacheDir: "/srv/cache" });
		expect(storage.mediaPath(CHANNEL, VIDEO)).toBe(join(mediaDir, `${CHANNEL}/${VIDEO}.mp4`));
		expect(storage.subtitlePath(CHANNEL, VIDEO, "en")).toBe(join(mediaDir, CHANNEL, `${VIDEO}.en.vtt`));
	} finally {
		await database.close();
	}
});

it("classifies existing shows and film holders without losing publisher details or changing YouTube", async () => {
	const database = await createPgliteDatabase();
	try {
		const migrations = readMigrationFiles(MIGRATIONS);
		const at = journal.entries.findIndex((entry) => entry.tag === "0019_channel_kind");
		expect(at).toBeGreaterThan(0);
		for (const [index, migration] of migrations.entries()) {
			if (index === at) {
				await database.rows(sql`
					INSERT INTO channel (id, source, name, active, subscribed, last_refresh, overrides, metadata,
						subscription_schedule, check_generation, check_policy)
					SELECT id, source, id, true, false, 0, '{}', jsonb_build_object('channel_kind', legacy, 'publisher', id),
						'{}', 0, 'inherit'
					FROM (VALUES ('ard.show', 'ard', 'show'), ('ard.station', 'ard', 'broadcaster'),
						('zdf.show', 'zdf', 'show'), ('zdf.station', 'zdf', 'broadcaster'), ('yt', 'youtube', 'show'))
						AS old(id, source, legacy)
				`);
			}
			for (const statement of migration.sql) await database.rows(sql.raw(statement));
		}
		expect(await database.rows(sql`SELECT id,kind,metadata FROM channel ORDER BY id`)).toEqual(
			[
				["ard.show", "series"],
				["ard.station", "films"],
				["yt", "channel"],
				["zdf.show", "series"],
				["zdf.station", "films"],
			].map(([id, kind]) => ({ id, kind, metadata: { publisher: id } })),
		);
	} finally {
		await database.close();
	}
});
