import { integerField, type Json, pyStr, ServerError } from "../../shared/lib/drf-fields.ts";
import { isoFromEpoch } from "../../shared/lib/format.ts";
import { type Storage, StorageKeyError } from "../../shared/storage/index.ts";
import type { PlaylistEntryWire, PlaylistWire } from "./schema.ts";

/** One entry of json_data["playlist_entries"]. */
export type EntryData = PlaylistEntryWire;

/**
 * A playlist as YoutubePlaylist.json_data holds it (common/src/domain.py playlist_data): the columns, the entries
 * in position order and extra, the stored metadata. Keys json_data has beyond the columns live in extra and are
 * stored as metadata again, playlist_thumbnail among them.
 */
export type PlaylistData = {
	id: string;
	name: string;
	description: string | null;
	channelId: string;
	channelName: string;
	active: boolean;
	subscribed: boolean;
	sortOrder: string;
	type: string;
	/** Epoch seconds. */
	lastRefresh: number;
	entries: EntryData[];
	extra: { [key: string]: Json };
};

/** ThumbManager.vid_thumb_path(): the cache-relative path of a video thumbnail. */
export function videoThumbPath(videoId: string): string {
	const first = [...videoId][0] ?? "";
	return `videos/${first.toLowerCase()}/${videoId}.jpg`;
}

const SCORE = integerField({ allowNull: true });

function entryWire(entry: EntryData): PlaylistEntryWire {
	return {
		youtube_id: entry.youtube_id,
		title: entry.title,
		uploader: entry.uploader,
		idx: entry.idx,
		downloaded: entry.downloaded,
	};
}

function serialize(
	data: PlaylistData,
	lastRefresh: string,
	thumbnail: Json | undefined,
	envelope: boolean,
): PlaylistWire {
	// A required CharField missing from a dict fails in DRF (KeyError), so Django answers 500.
	if (thumbnail === undefined) throw new ServerError(`playlist ${data.id}: json_data has no playlist_thumbnail`);
	const wire: PlaylistWire = {
		playlist_active: data.active,
		playlist_channel: data.channelName,
		playlist_channel_id: data.channelId,
		playlist_description: data.description,
		playlist_entries: data.entries.map(entryWire),
		playlist_id: data.id,
		playlist_last_refresh: lastRefresh,
		playlist_name: data.name,
		playlist_subscribed: data.subscribed,
		playlist_sort_order: data.sortOrder,
		playlist_thumbnail: thumbnail === null ? null : pyStr(thumbnail),
		playlist_type: data.type,
	};
	// Optional fields of the serializer, present when the stored metadata carries them.
	if (envelope && "_index" in data.extra) {
		const index = data.extra._index;
		wire._index = index === null || index === undefined ? null : pyStr(index);
	}
	if (envelope && "_score" in data.extra) {
		const score = data.extra._score;
		wire._score = score === null || score === undefined ? null : (SCORE.represent(score) as number);
	}
	return wire;
}

/** PlaylistSerializer(json_data) as the POST views answer: epoch seconds as text and the stored thumbnail. */
export function rawWire(data: PlaylistData): PlaylistWire {
	return serialize(data, String(data.lastRefresh), data.extra.playlist_thumbnail, true);
}

/**
 * get_document and get_document_list: SearchProcess._process_playlist, then without _index and _score. The thumbnail
 * is the first entry's video thumbnail when that video is archived and its thumbnail is in the cache, otherwise the
 * playlist's own artwork.
 */
export async function presentedWire(data: PlaylistData, storage: Storage): Promise<PlaylistWire> {
	let thumbnail = `/media/thumb/playlist/${data.id}.jpg`;
	const first = data.entries[0];
	if (first?.downloaded && (await videoThumbExists(storage, first.youtube_id))) {
		thumbnail = `/media/thumb/video/${first.youtube_id}.jpg`;
	}
	return serialize(data, isoFromEpoch(data.lastRefresh), thumbnail, false);
}

async function videoThumbExists(storage: Storage, videoId: string): Promise<boolean> {
	try {
		return (await storage.stat(storage.cachePath({ kind: "video-thumb", videoId }))) !== null;
	} catch (error) {
		// Not a YouTube video ID: no thumbnail of the cache layout can belong to it.
		if (error instanceof StorageKeyError) return false;
		throw error;
	}
}
