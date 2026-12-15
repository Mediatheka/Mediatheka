import { access } from "node:fs/promises";
import { and, asc, eq, inArray, type SQL, sql } from "drizzle-orm";
import type { AppDatabase } from "../../shared/db/client.ts";
import { playlist, playlistEntry, video } from "../../shared/db/schema/index.ts";
import { bestRanked, rankedMatch, webMatch } from "../../shared/db/search.ts";
import { isoFromEpoch } from "../../shared/lib/format.ts";
import { type Storage, StorageKeyError } from "../../shared/storage/index.ts";

// The playlist part of Django's search: _search_playlists, domain.py playlist_data and SearchProcess._process_playlist.
// features/playlists is being written in parallel; this local read of its tables (and of video IDs for
// "downloaded") moves there as its exported search read once it lands.

type PlaylistRow = typeof playlist.$inferSelect;
type Doc = Record<string, unknown>;

export type PlaylistSearchFilters = { state?: SQL; web?: boolean; active?: boolean; subscribed?: boolean };
export type RankedPlaylist = { row: PlaylistRow; score: number };

/** Ranked playlists over name and description, at most 30; without terms the first 30 by name, scored 1. */
export async function searchPlaylists(
	db: AppDatabase,
	{ terms, filters = {}, fuzzy = true }: { terms: string; filters?: PlaylistSearchFilters; fuzzy?: boolean },
): Promise<RankedPlaylist[]> {
	const conditions: SQL[] = filters.state ? [filters.state] : [];
	if (filters.active !== undefined) conditions.push(eq(playlist.active, filters.active));
	if (filters.subscribed !== undefined) conditions.push(eq(playlist.subscribed, filters.subscribed));
	if (!terms) {
		const rows = await db
			.select()
			.from(playlist)
			.where(conditions.length ? and(...conditions) : undefined)
			.orderBy(asc(playlist.name), asc(playlist.id))
			.limit(30);
		return rows.map((row) => ({ row, score: 1 }));
	}
	const match = rankedMatch({ id: playlist.id, fields: [playlist.name, playlist.description], terms, fuzzy });
	const read = (where: SQL, order: SQL) =>
		db
			.select({ row: playlist, score: match.score })
			.from(playlist)
			.where(and(...conditions, where))
			.orderBy(order, asc(playlist.id))
			.limit(30);
	if (filters.web) {
		const rows = await read(webMatch([playlist.name, playlist.description], terms), sql`${match.score} desc`);
		return rows.map((row) => ({ ...row, score: Number(row.score) || 0 }));
	}
	const indexed = await read(match.indexed, sql`${match.score} desc`);
	const partial = await read(match.partial, match.nearest);
	return bestRanked([indexed, partial], ({ row, score }) => ({ score: Number(score) || 0, id: row.id })).map(
		({ row, score }) => ({ row, score: Number(score) || 0 }),
	);
}

function sortedKeys(data: Doc): Doc {
	return Object.fromEntries(Object.entries(data).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
}

/**
 * Path(...).exists() of a video thumbnail in the cache. An ID outside the YouTube pattern has none here: Django would
 * look the path up, but /media/thumb/video/ could not serve it either.
 */
async function hasThumbnail(storage: Storage, videoId: string): Promise<boolean> {
	let path: string;
	try {
		path = storage.cachePath({ kind: "video-thumb", videoId });
	} catch (error) {
		if (error instanceof StorageKeyError) return false;
		throw error;
	}
	return access(path).then(
		() => true,
		() => false,
	);
}

/** playlist_data processed by _process_playlist, keys sorted, for each row in order. */
export async function playlistDocuments(
	db: AppDatabase,
	storage: Storage,
	rows: readonly PlaylistRow[],
): Promise<Doc[]> {
	if (!rows.length) return [];
	const entries = await db
		.select()
		.from(playlistEntry)
		.where(
			inArray(
				playlistEntry.playlistId,
				rows.map((row) => row.id),
			),
		)
		.orderBy(asc(playlistEntry.position), asc(playlistEntry.id));
	const videoIds = [...new Set(entries.map((entry) => entry.videoId))];
	const downloaded = new Set(
		videoIds.length
			? (await db.select({ id: video.id }).from(video).where(inArray(video.id, videoIds))).map((row) => row.id)
			: [],
	);
	return Promise.all(
		rows.map(async (row) => {
			const own = entries
				.filter((entry) => entry.playlistId === row.id)
				.map((entry) => ({
					youtube_id: entry.videoId,
					idx: entry.position,
					title: entry.title,
					uploader: entry.uploader,
					downloaded: downloaded.has(entry.videoId),
				}));
			const metadata = row.metadata;
			if (typeof metadata !== "object" || metadata === null || Array.isArray(metadata)) {
				throw new TypeError(`playlist ${row.id} metadata is not an object`);
			}
			let thumbnail = `/media/thumb/playlist/${row.id}.jpg`;
			const head = own[0];
			if (head?.downloaded && (await hasThumbnail(storage, head.youtube_id))) {
				thumbnail = `/media/thumb/video/${head.youtube_id}.jpg`;
			}
			return sortedKeys({
				// Imported rows can carry an old index name.
				...("_index" in metadata ? { ...metadata, _index: "playlist" } : metadata),
				playlist_id: row.id,
				playlist_name: row.name,
				playlist_description: row.description,
				playlist_channel_id: row.channelId || "",
				playlist_channel: row.channelName || "",
				playlist_active: row.active,
				playlist_subscribed: row.subscribed,
				playlist_sort_order: row.sortOrder,
				playlist_type: row.playlistType,
				playlist_last_refresh: isoFromEpoch(row.lastRefresh),
				playlist_entries: own,
				playlist_thumbnail: thumbnail,
			});
		}),
	);
}
