import { randomUUID } from "node:crypto";
import { and, asc, desc, eq, exists, inArray, ne, or, type SQL, sql } from "drizzle-orm";
import type { AppDatabase, Database } from "../../shared/db/client.ts";
import { playlistStatus, progressStates, type Status } from "../../shared/db/collection.ts";
import { playlist, playlistEntry, video, videoWatch } from "../../shared/db/schema/index.ts";
import { webMatch } from "../../shared/db/search.ts";
import type { Json } from "../../shared/lib/drf-fields.ts";
import { isToolFailure } from "../../shared/media-tools/process.ts";
import { followedChannels } from "../channels/index.ts";
import { deleteVideo, findVideoRecord } from "../videos/index.ts";
import type { CustomAction, ListQuery, SortOrder } from "./schema.ts";
import { type EntryData, type PlaylistData, videoThumbPath } from "./wire.ts";

// django:playlist/src/index.py (YoutubePlaylist) and common/src/domain.py (playlist_data, save_playlist) on the
// Drizzle tables. features/videos supplies video records and the video delete; whether an entry's video is archived
// and whether an account watched it are read from video and video_watch directly until it exports such reads.

/**
 * Renders a playlist's artwork in the cache (ThumbManager(id, "playlist").download(source)): source is the
 * cache-relative thumbnail of its first video, or false for the default artwork. Needs image tools, so download processing/archive maintenance
 * implement it; until then the artwork file stays as it is.
 */
export type PlaylistArt = (playlistId: string, source: string | false) => Promise<void>;
export const keepPlaylistArt: PlaylistArt = async () => {};

/**
 * Django renders the artwork with Pillow inside the process, so its renderer is never missing. Here missing or
 * failing image tools leave the previous artwork and keep the edit instead of failing the request; the log keeps
 * the cause. Every other failure (a missing cache thumbnail, bytes that are no image) fails as in Django.
 */
async function renderArt(art: PlaylistArt, playlistId: string, source: string | false): Promise<void> {
	try {
		await art(playlistId, source);
	} catch (error) {
		if (!isToolFailure(error)) throw error;
		console.error(`${playlistId}: playlist artwork not rendered, the previous artwork stays`, error);
	}
}

type PlaylistRow = typeof playlist.$inferSelect;

function nowSeconds(): number {
	return Math.trunc(Date.now() / 1000);
}

function isRecord(value: unknown): value is { [key: string]: Json } {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

// _index_metadata(): rows imported from the search index can carry an old index name.
function indexMetadata(metadata: { [key: string]: Json }): { [key: string]: Json } {
	return "_index" in metadata ? { ...metadata, _index: "playlist" } : metadata;
}

/** playlist_data() of many rows: entries in position order, downloaded when the video is archived. */
async function toData(db: AppDatabase, rows: readonly PlaylistRow[]): Promise<PlaylistData[]> {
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
	const archived = new Set(
		videoIds.length
			? (await db.select({ id: video.id }).from(video).where(inArray(video.id, videoIds))).map((row) => row.id)
			: [],
	);
	const byPlaylist = new Map<string, EntryData[]>();
	for (const entry of entries) {
		const list = byPlaylist.get(entry.playlistId) ?? [];
		list.push({
			youtube_id: entry.videoId,
			title: entry.title,
			uploader: entry.uploader,
			idx: entry.position,
			downloaded: archived.has(entry.videoId),
		});
		byPlaylist.set(entry.playlistId, list);
	}
	return rows.map((row) => {
		if (!isRecord(row.metadata)) throw new TypeError(`playlist ${row.id}: metadata is not an object`);
		return {
			id: row.id,
			name: row.name,
			description: row.description,
			channelId: row.channelId,
			channelName: row.channelName,
			active: row.active,
			subscribed: row.subscribed,
			sortOrder: row.sortOrder,
			type: row.playlistType,
			lastRefresh: row.lastRefresh,
			entries: byPlaylist.get(row.id) ?? [],
			extra: indexMetadata(row.metadata),
		};
	});
}

/** YoutubePlaylist.get_from_db(); lock holds the row for an edit in the same transaction. */
export async function loadPlaylist(
	db: AppDatabase,
	playlistId: string,
	{ lock = false } = {},
): Promise<PlaylistData | undefined> {
	const query = db.select().from(playlist).where(eq(playlist.id, playlistId));
	const rows = lock ? await query.for("update") : await query;
	return (await toData(db, rows))[0];
}

/**
 * Serializes changes to which playlists keep videos from a channel's rolling window with the window's deletions
 *: the save and the cleanup take it before they read the pins, playlist writers before they lock a playlist
 * row, so a playlist subscribed or extended meanwhile cannot lose a video it just pinned. Transaction-scoped; it is
 * reentrant, and always taken before row locks to keep one lock order.
 */
export async function lockPins(db: AppDatabase): Promise<void> {
	await db.execute(sql`SELECT pg_advisory_xact_lock(hashtext('youtube-archivar:retention'))`);
}

/** save_playlist(): the row with extra as its metadata, and the entries renumbered in list order. */
export async function savePlaylist(db: AppDatabase, data: PlaylistData): Promise<void> {
	await lockPins(db);
	const values = {
		name: data.name,
		description: data.description,
		channelId: data.channelId,
		channelName: data.channelName,
		active: data.active,
		subscribed: data.subscribed,
		sortOrder: data.sortOrder,
		playlistType: data.type,
		lastRefresh: data.lastRefresh,
		// Cast from text: postgres-js would otherwise encode the JSON a second time.
		metadata: sql`${JSON.stringify(indexMetadata(data.extra))}::jsonb`,
	};
	await db
		.insert(playlist)
		.values({ id: data.id, ...values })
		.onConflictDoUpdate({ target: playlist.id, set: values });
	await db.delete(playlistEntry).where(eq(playlistEntry.playlistId, data.id));
	if (data.entries.length) {
		await db.insert(playlistEntry).values(
			data.entries.map((entry, position) => ({
				playlistId: data.id,
				videoId: entry.youtube_id,
				position,
				title: entry.title || "",
				uploader: entry.uploader,
			})),
		);
	}
}

export type ListFilter = Pick<ListQuery, "sort" | "order" | "q" | "status"> & {
	started?: string[];
	userId: number;
	channel?: string;
	subscribed?: boolean | null;
	type?: "regular" | "custom" | "none";
};

/**
 * The playlists of the caller's library (common/src/visibility.py library_playlists): those of followed channels,
 * and ownerless (custom) playlists holding an archived video of a followed channel. A channel page lists its own
 * playlists, followed or not.
 */
function libraryScope(db: AppDatabase, userId: number): SQL | undefined {
	const followed = followedChannels(db, userId);
	const holdsFollowedVideo = db
		.select({ id: playlistEntry.id })
		.from(playlistEntry)
		.where(
			and(
				eq(playlistEntry.playlistId, playlist.id),
				inArray(
					playlistEntry.videoId,
					db.select({ id: video.id }).from(video).where(inArray(video.channelId, followed)),
				),
			),
		);
	return or(
		and(ne(playlist.channelId, ""), inArray(playlist.channelId, followed)),
		and(eq(playlist.channelId, ""), exists(holdsFollowedVideo)),
	);
}

/** QueryBuilder plus the library scope: one page with ID as the tie-breaker, and how many match. */
export async function listPlaylists(
	db: AppDatabase,
	filter: ListFilter,
	page: { offset: number; limit: number },
): Promise<{ data: PlaylistData[]; states: (Status | null)[]; count: number }> {
	const conditions: (SQL | undefined)[] = [];
	if (filter.channel) conditions.push(eq(playlist.channelId, filter.channel));
	else conditions.push(libraryScope(db, filter.userId));
	if (filter.subscribed !== undefined && filter.subscribed !== null) {
		conditions.push(eq(playlist.subscribed, filter.subscribed));
	}
	const state = playlistStatus(filter.userId, filter.started ?? []);
	if (filter.status) conditions.push(inArray(state, progressStates(filter.status)));
	if (filter.q) conditions.push(webMatch([playlist.name, playlist.description], filter.q));
	if (filter.type) conditions.push(eq(playlist.playlistType, filter.type));
	const where = and(...conditions);
	const key =
		filter.sort === "videos"
			? db.$count(playlistEntry, eq(playlistEntry.playlistId, playlist.id))
			: filter.sort === "refreshed"
				? playlist.lastRefresh
				: filter.sort === "channel"
					? playlist.channelName
					: playlist.name;
	const rows = await db
		.select({ row: playlist, state: filter.started ? state : sql<null>`null` })
		.from(playlist)
		.where(where)
		.orderBy(filter.order === "desc" ? desc(key) : asc(key), asc(playlist.id))
		.offset(page.offset)
		.limit(page.limit);
	return {
		data: await toData(
			db,
			rows.map((item) => item.row),
		),
		states: rows.map((item) => item.state),
		count: await db.$count(playlist, where),
	};
}

/** set_playlist_thumbnail(): the first entry's video thumbnail, or False without entries; then the artwork. */
async function setThumbnail(data: PlaylistData, art: PlaylistArt): Promise<void> {
	const first = data.entries[0];
	const thumbnail = first ? videoThumbPath(first.youtube_id) : false;
	data.extra.playlist_thumbnail = thumbnail;
	await renderArt(art, data.id, thumbnail);
}

/** YoutubePlaylist.create(): an empty custom playlist named by the caller, under a new playlist_<uuid4> ID. */
export async function createCustomPlaylist(database: Database, art: PlaylistArt, name: string): Promise<PlaylistData> {
	const data: PlaylistData = {
		id: `playlist_${randomUUID()}`,
		name,
		// Django stores False here, which the text column keeps as "False".
		description: "False",
		channelId: "",
		channelName: "",
		active: false,
		subscribed: false,
		sortOrder: "top",
		type: "custom",
		lastRefresh: nowSeconds(),
		entries: [],
		extra: { playlist_thumbnail: false },
	};
	await savePlaylist(database.db, data);
	await renderArt(art, data.id, false);
	return data;
}

/**
 * add_video_to_playlist(): appends an archived video once. Returns undefined where Django fails with a TypeError
 * (a video that is not indexed or has no download date), which the view answers as "failed to add video".
 */
async function addVideo(db: AppDatabase, art: PlaylistArt, data: PlaylistData, videoId: string) {
	const record = await findVideoRecord(db, videoId);
	const downloadedAt = record?.row.downloadedAt ?? null;
	if (!record || downloadedAt === null) return undefined;
	if (data.entries.some((entry) => entry.youtube_id === videoId)) return data;
	data.entries.push({
		youtube_id: record.row.id,
		title: record.row.title,
		uploader: record.channel.name,
		idx: data.entries.length,
		downloaded: Math.trunc(downloadedAt.getTime() / 1000) > 0,
	});
	data.lastRefresh = nowSeconds();
	await setThumbnail(data, art);
	await savePlaylist(db, data);
	return data;
}

async function isWatched(db: AppDatabase, userId: number, videoId: string): Promise<boolean> {
	const rows = await db
		.select({ id: videoWatch.id })
		.from(videoWatch)
		.where(and(eq(videoWatch.userId, userId), eq(videoWatch.videoId, videoId)))
		.limit(1);
	return rows.length > 0;
}

/**
 * move_video(): removes the entry or moves it up, down, to the top or the bottom; with hide_watched, up and down
 * skip over videos the account has watched. As in Django a video that is not in the playlist acts on the last
 * entry (Python's index -1), and an empty playlist fails.
 */
async function moveVideo(
	db: AppDatabase,
	art: PlaylistArt,
	data: PlaylistData,
	move: { videoId: string; action: Exclude<CustomAction, "create">; hideWatched: boolean; userId: number },
): Promise<PlaylistData> {
	const entries = data.entries;
	if (!entries.length) throw new RangeError(`playlist ${data.id}: list index out of range`);
	let index = entries.findIndex((entry) => entry.youtube_id === move.videoId);
	const [item] = entries.splice(index, 1);
	if (!item) throw new RangeError(`playlist ${data.id}: list index out of range`);
	if (move.action !== "remove") {
		const watched = async (at: number) => {
			const entry = entries.at(at);
			return entry !== undefined && (await isWatched(db, move.userId, entry.youtube_id));
		};
		if (move.action === "up") {
			do index = Math.max(0, index - 1);
			while (move.hideWatched && index !== 0 && (await watched(index)));
		} else if (move.action === "down") {
			do index = Math.min(entries.length, index + 1);
			while (move.hideWatched && index !== entries.length && (await watched(index - 1)));
		} else index = move.action === "top" ? 0 : entries.length;
		entries.splice(index, 0, item);
	}
	data.lastRefresh = nowSeconds();
	entries.forEach((entry, position) => {
		entry.idx = position;
	});
	await setThumbnail(data, art);
	await savePlaylist(db, data);
	return data;
}

export type CustomEdit = { action: CustomAction; videoId: string; userId: number; hideWatched: boolean };

/** PlaylistCustomApiView's edit of a custom playlist, under a row lock; undefined where adding the video failed. */
export function editCustomPlaylist(
	database: Database,
	art: PlaylistArt,
	playlistId: string,
	edit: CustomEdit,
): Promise<PlaylistData | undefined> {
	return database.transaction(async ({ db }) => {
		await lockPins(db);
		const data = await loadPlaylist(db, playlistId, { lock: true });
		if (!data) throw new Error(`playlist ${playlistId} disappeared during the edit`);
		if (edit.action === "create") return addVideo(db, art, data, edit.videoId);
		return moveVideo(db, art, data, { ...edit, action: edit.action });
	});
}

/** change_subscribe() and change_sort_order() of an indexed playlist; it is never scraped again here. */
export function updatePlaylist(
	database: Database,
	playlistId: string,
	change: { subscribed: boolean } | { sortOrder: SortOrder },
): Promise<PlaylistData> {
	return database.transaction(async ({ db }) => {
		await lockPins(db);
		const data = await loadPlaylist(db, playlistId, { lock: true });
		if (!data) throw new Error(`playlist ${playlistId} disappeared during the update`);
		if ("subscribed" in change) data.subscribed = change.subscribed;
		else data.sortOrder = change.sortOrder;
		await savePlaylist(db, data);
		return data;
	});
}

/**
 * PlaylistApiView.delete: the playlist and its entries; with deleteVideos also every archived video in it, files
 * included. Like Django it fails for a playlist that is not indexed.
 */
export async function deletePlaylist(
	database: Database,
	mediaDir: string,
	playlistId: string,
	deleteVideos: boolean,
): Promise<void> {
	console.log(`${playlistId}: delete playlist`);
	const data = await loadPlaylist(database.db, playlistId);
	if (!data) throw new Error(`playlist ${playlistId} is not indexed`);
	if (deleteVideos) {
		for (const entry of data.entries) {
			if (entry.downloaded) await deleteVideo(database, mediaDir, entry.youtube_id);
		}
	}
	// Entries go with the playlist (ON DELETE CASCADE); the artwork file stays in the cache, as in Django.
	await database.db.delete(playlist).where(eq(playlist.id, playlistId));
}
