import { inArray } from "drizzle-orm";
import type { Database } from "../../shared/db/client.ts";
import { video } from "../../shared/db/schema/index.ts";
import type { Json } from "../../shared/lib/drf-fields.ts";
import type { YtDlp, YtDlpFailure } from "../../shared/ytdlp/index.ts";
import { loadPlaylist, type PlaylistArt, savePlaylist } from "./service.ts";
import type { EntryData, PlaylistData } from "./wire.ts";

// backend/playlist/src/index.py YoutubePlaylist.build_json, change_subscribe and update_playlist: an indexed playlist
// comes from PostgreSQL, or from one flat yt-dlp listing of its YouTube page.

export type PlaylistIndexDeps = Readonly<{
	database: Database;
	ytdlp: Pick<YtDlp, "listEntries">;
	/**
	 * YoutubeChannel.build_json(upload=True): makes sure the owner channel is indexed, from yt-dlp when it is not.
	 * features/channels' indexChannel implements it.
	 */
	indexChannel: (channelId: string) => Promise<void>;
	/** ThumbManager(id, "playlist").download(): here with the playlist's YouTube thumbnail URL, or false. */
	art: PlaylistArt;
	/** Epoch seconds. */
	now?: () => number;
}>;

const PLAYLIST_URL = "https://www.youtube.com/playlist?list=";

/** The flat listing yt-dlp returned (youtube_meta), whose entries PendingList queues. */
export type Listing = Record<string, unknown> & { entries: (Record<string, unknown> & { id: string })[] };

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Python's dict[key], which raises for a missing key. */
function required(meta: Record<string, unknown>, key: string): unknown {
	if (!Object.hasOwn(meta, key)) throw new Error(`playlist metadata has no ${key}`);
	return meta[key];
}

/** process_youtube_meta: the playlist thumbnail is the last one yt-dlp lists, false without any. */
function thumbnailOf(meta: Record<string, unknown>, playlistId: string): Json {
	const thumbnails = required(meta, "thumbnails");
	if (!Array.isArray(thumbnails)) throw new Error("playlist thumbnails are not a list");
	const last = thumbnails.at(-1);
	if (last === undefined) {
		console.log(`${playlistId}: thumbnail extraction failed`);
		return false;
	}
	if (!isRecord(last)) throw new Error("playlist thumbnail is not an object");
	return required(last, "url") as Json;
}

/**
 * build_json(): the stored playlist, or with scrape (and for a playlist that is not stored) the playlist as YouTube
 * lists it now, keeping the stored subscription and sort order. Null when yt-dlp returns no listing. The owner
 * channel gets indexed on the way; nothing of the playlist is saved.
 */
export async function buildPlaylist(
	deps: PlaylistIndexDeps,
	playlistId: string,
	{ scrape = false }: { scrape?: boolean } = {},
): Promise<PlaylistData | null> {
	const stored = await loadPlaylist(deps.database.db, playlistId);
	if (stored && !scrape) return stored;
	return (await scrapePlaylist(deps, playlistId, stored))?.data ?? null;
}

/** get_from_youtube and process_youtube_meta: the playlist as YouTube lists it now, with the listing (youtube_meta). */
async function scrapePlaylist(
	deps: PlaylistIndexDeps,
	playlistId: string,
	stored: PlaylistData | undefined,
	onFailure?: (failure: YtDlpFailure) => void,
): Promise<{ data: PlaylistData; meta: Listing } | null> {
	const subscribed = stored?.subscribed ?? false;
	const sortOrder = stored?.sortOrder ?? "top";
	const listing = await deps.ytdlp.listEntries(`${PLAYLIST_URL}${playlistId}`, {
		playlistItems: `::${sortOrder === "top" ? 1 : -1}`,
	});
	if (!listing.ok) {
		onFailure?.(listing.failure);
		return null;
	}
	const meta = listing.value as Listing;
	const thumbnail = thumbnailOf(meta, playlistId);
	const channelId = meta.channel_id;
	if (!channelId) throw new Error("Failed to extract Channel ID for Playlist");
	const now = deps.now ?? (() => Math.trunc(Date.now() / 1000));
	const data: PlaylistData = {
		id: playlistId,
		name: String(required(meta, "title") ?? ""),
		// save_playlist stores "" when the metadata has no description.
		description: meta.description ? String(meta.description) : "",
		channelId: String(channelId),
		channelName: String(required(meta, "channel") ?? ""),
		active: true,
		subscribed,
		sortOrder,
		type: "regular",
		lastRefresh: now(),
		entries: [],
		extra: { playlist_thumbnail: thumbnail },
	};
	await deps.indexChannel(data.channelId);
	const ids = listing.value.entries.map((entry) => entry.id);
	const archived = new Set(
		ids.length
			? (await deps.database.db.select({ id: video.id }).from(video).where(inArray(video.id, ids))).map((row) => row.id)
			: [],
	);
	data.entries = listing.value.entries.map(
		(entry, idx): EntryData => ({
			youtube_id: entry.id,
			title: entry.title ?? "",
			uploader: typeof entry.channel === "string" ? entry.channel : null,
			idx,
			downloaded: archived.has(entry.id),
		}),
	);
	return { data, meta };
}

async function save(database: Database, data: PlaylistData): Promise<void> {
	await database.transaction(({ db }) => savePlaylist(db, data));
}

/**
 * change_subscribe(): subscribes or unsubscribes a playlist, indexing it from YouTube first when it is not stored.
 * Throws where Django fails: yt-dlp gave no listing of a playlist that is not stored.
 */
export async function subscribePlaylist(
	deps: PlaylistIndexDeps,
	playlistId: string,
	subscribed: boolean,
): Promise<PlaylistData> {
	const data = await buildPlaylist(deps, playlistId);
	if (!data) throw new Error(`${playlistId}: failed to get playlist metadata`);
	data.subscribed = subscribed;
	await save(deps.database, data);
	return data;
}

/**
 * update_playlist(): scrapes the playlist again, saves it and renders its artwork. With skipOnEmpty a playlist none
 * of whose entries is archived is left unsaved. Null where Django returns False (no listing), after onFailure got
 * yt-dlp's failure; otherwise the playlist as scraped and whether it was saved.
 */
export async function refreshPlaylist(
	deps: PlaylistIndexDeps,
	playlistId: string,
	{ skipOnEmpty = false, onFailure }: { skipOnEmpty?: boolean; onFailure?: (failure: YtDlpFailure) => void } = {},
): Promise<{ data: PlaylistData; meta: Listing; saved: boolean } | null> {
	const stored = await loadPlaylist(deps.database.db, playlistId);
	const scraped = await scrapePlaylist(deps, playlistId, stored, onFailure);
	if (!scraped) return null;
	const { data, meta } = scraped;
	if (skipOnEmpty && !data.entries.some((entry) => entry.downloaded)) return { data, meta, saved: false };
	await save(deps.database, data);
	const thumbnail = data.extra.playlist_thumbnail;
	await deps.art(playlistId, typeof thumbnail === "string" ? thumbnail : false);
	return { data, meta, saved: true };
}

/**
 * update_playlist() as PendingList._parse_playlist reads it: the playlist's name and owner with the entries of its
 * fresh listing (youtube_meta), or null where no listing came back.
 */
export async function playlistListing(
	deps: PlaylistIndexDeps,
	playlistId: string,
): Promise<{ name: string; channel: string; channel_id: string; entries: Listing["entries"] } | null> {
	const refreshed = await refreshPlaylist(deps, playlistId);
	if (!refreshed) return null;
	const { data, meta } = refreshed;
	return { name: data.name, channel: data.channelName, channel_id: data.channelId, entries: meta.entries };
}
