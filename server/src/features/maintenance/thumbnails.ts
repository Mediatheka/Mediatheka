import { readdir, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { sql } from "drizzle-orm";
import { z } from "zod";
import type { Database } from "../../shared/db/client.ts";
import type { JobContext } from "../../shared/jobs/index.ts";
import type { Storage } from "../../shared/storage/index.ts";
import type { ChannelArt } from "../channels/index-channel.ts";
import type { PlaylistArt } from "../playlists/index.ts";

// django:download/src/thumbnails.py ThumbValidator: missing artwork of active videos, pending downloads, active
// channels and active playlists is fetched again; cached artwork of items no longer indexed is deleted.

export type ThumbnailCheckDeps = Readonly<{
	database: Database;
	storage: Storage;
	/** ThumbManager.download_video_thumb(url, skip_existing=True), with the placeholder as fallback. */
	videoThumb: (videoId: string, url: string | null, options: { skipExisting?: boolean }) => Promise<void>;
	/** ThumbManager.download_channel_art(urls, skip_existing=True). */
	channelArt: (
		channelId: string,
		urls: Parameters<ChannelArt>[1],
		options?: { skipExisting?: boolean },
	) => Promise<void>;
	/** ThumbManager.download_playlist_thumb(url): playlist art rendering is archive maintenance's. */
	playlistArt: PlaylistArt;
}>;

const PAGE = 1000;
const videoRow = z.object({ id: z.string(), url: z.string().nullable() });
const channelRow = z.object({
	id: z.string(),
	thumb: z.string().nullable(),
	banner: z.string().nullable(),
	tvart: z.string().nullable(),
});
const playlistRow = z.object({ id: z.string(), thumbnail: z.unknown() });

async function exists(path: string): Promise<boolean> {
	return Boolean(await stat(path).catch(() => null));
}

/** Rows of a query in pages of 1000 ordered by ID, as Django iterates with chunk_size=1000. */
async function* pages<T>(
	database: Database,
	schema: z.ZodType<T & { id: string }>,
	page: (after: string) => ReturnType<typeof sql>,
) {
	let after = "";
	for (;;) {
		const rows = z.array(schema).parse(await database.rows(page(after)));
		yield* rows;
		const last = rows.at(-1);
		if (!last || rows.length < PAGE) return;
		after = last.id;
	}
}

/** ThumbValidator.validate. */
export async function validateThumbnails(deps: ThumbnailCheckDeps): Promise<void> {
	const textOf = (key: string) =>
		sql`CASE WHEN jsonb_typeof(metadata -> ${key}) = 'string' THEN metadata ->> ${key} END`;
	for (const table of ["video", "download"] as const) {
		const where = table === "video" ? sql`active` : sql`status = 'pending'`;
		for await (const row of pages(
			deps.database,
			videoRow,
			(after) => sql`
			SELECT id, ${textOf("vid_thumb_url")} AS url FROM ${sql.identifier(table)}
			WHERE ${where} AND id > ${after} ORDER BY id LIMIT ${PAGE}
		`,
		)) {
			await deps.videoThumb(row.id, row.url, { skipExisting: true });
		}
	}
	for await (const row of pages(
		deps.database,
		channelRow,
		(after) => sql`
		SELECT id, ${textOf("channel_thumb_url")} AS thumb, ${textOf("channel_banner_url")} AS banner,
			${textOf("channel_tvart_url")} AS tvart
		FROM channel WHERE active AND id > ${after} ORDER BY id LIMIT ${PAGE}
	`,
	)) {
		await deps.channelArt(row.id, { thumb: row.thumb, banner: row.banner, tvart: row.tvart }, { skipExisting: true });
	}
	for await (const row of pages(
		deps.database,
		playlistRow,
		(after) => sql`
		SELECT id, metadata -> 'playlist_thumbnail' AS thumbnail
		FROM playlist WHERE active AND id > ${after} ORDER BY id LIMIT ${PAGE}
	`,
	)) {
		if (await exists(deps.storage.cachePath({ kind: "playlist-thumb", playlistId: row.id }))) continue;
		await deps.playlistArt(row.id, typeof row.thumbnail === "string" ? row.thumbnail : false);
	}
}

async function report(task: JobContext | undefined, message: string): Promise<void> {
	console.log(message);
	await task?.progress([message]);
}

async function ids(database: Database, query: ReturnType<typeof sql>): Promise<Set<string>> {
	return new Set((await database.rows(query)).map((row) => String(row.id)));
}

/** ThumbValidator.clean_up: deletes video thumbnails, channel art and playlist art of items no longer indexed. */
export async function cleanUpThumbnails(deps: ThumbnailCheckDeps, task?: JobContext): Promise<void> {
	const cache = deps.storage.cacheDir;
	const videoDir = join(cache, "videos");
	for (const folder of await readdir(videoDir, { withFileTypes: true })) {
		if (!folder.isDirectory()) continue;
		const folderPath = join(videoDir, folder.name);
		// The stored ID is the whole name before ".jpg": IDs of sources other than YouTube hold a dot.
		const present = new Set(
			(await readdir(folderPath)).map((name) => (name.endsWith(".jpg") ? name.slice(0, -".jpg".length) : name)),
		);
		// id__istartswith: the folder is the lower-cased first character of the video ID.
		const should = await ids(
			deps.database,
			sql`SELECT id FROM video WHERE starts_with(lower(id), lower(${folder.name}))
				UNION SELECT id FROM download WHERE starts_with(lower(id), lower(${folder.name}))`,
		);
		const toDelete = [...present].filter((thumb) => !should.has(thumb));
		for (const thumb of toDelete) await rm(join(folderPath, `${thumb}.jpg`), { force: true });
		if (toDelete.length) {
			await report(task, `[thumbs][video][${folder.name}] delete ${toDelete.length} unused thumbnails`);
		}
	}

	const channelDir = join(cache, "channels");
	const channelArt = await readdir(channelDir);
	// "<channel_id>_<art>.jpg"; channel IDs may themselves hold underscores and a dot.
	const ownerOf = (name: string) => /^(.+)_(?:banner|thumb|tvart)\.jpg$/.exec(name)?.[1] ?? null;
	const artOwners = new Set(channelArt.map((name) => name.split("_").slice(0, -1).join("_")));
	const channels = await ids(
		deps.database,
		sql`SELECT id FROM channel WHERE id IN (SELECT jsonb_array_elements_text(${JSON.stringify([...artOwners])}::jsonb))`,
	);
	const goneChannels = new Set([...artOwners].filter((id) => !channels.has(id)));
	for (const name of channelArt) {
		const owner = ownerOf(name);
		if (owner !== null && goneChannels.has(owner)) await rm(join(channelDir, name), { force: true });
	}
	if (goneChannels.size) await report(task, `[thumbs][channel] delete ${goneChannels.size} unused channel art`);

	const playlistDir = join(cache, "playlists");
	const playlistArt = new Set((await readdir(playlistDir)).map((name) => name.split(".")[0] ?? ""));
	const playlists = await ids(
		deps.database,
		sql`SELECT id FROM playlist WHERE id IN (SELECT jsonb_array_elements_text(${JSON.stringify([...playlistArt])}::jsonb))`,
	);
	const gonePlaylists = [...playlistArt].filter((id) => !playlists.has(id));
	for (const id of gonePlaylists) await rm(join(playlistDir, `${id}.jpg`), { force: true });
	if (gonePlaylists.length) {
		await report(task, `[thumbs][playlist] delete ${gonePlaylists.length} unused playlist art`);
	}
}
