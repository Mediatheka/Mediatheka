import type { channel, video } from "../../shared/db/schema/index.ts";
import { legacyKind, videoKinds } from "../../shared/kinds.ts";
import { booleanField, charField, integerField, type Json } from "../../shared/lib/drf-fields.ts";
import { durationString, isoFromEpoch } from "../../shared/lib/format.ts";
import { truthy } from "../../shared/lib/python.ts";
import { channelPageUrl, videoUrl, youtube } from "../../shared/sources/index.ts";
import { copyOwner } from "../../shared/sources/youtube/library.ts";
import type { ChannelWire } from "../channels/index.ts";
import type { PlayerWire, VideoWire } from "./schema.ts";

// A video as Django's API shows it, in three steps as there: common/src/domain.py video_data (the
// record), common/src/search_processor.py _process_video (the processed document, which search answers
// unserialized) and video/serializers.py VideoSerializer (what the video routes answer).

export type VideoRow = typeof video.$inferSelect;
export type ChannelRow = typeof channel.$inferSelect;

/** A video with what its documents need: its channel, the exact published timestamp and its playlists. */
export type VideoRecord = {
	row: VideoRow;
	channel: ChannelRow;
	/** Python's isoformat() of video.published, microseconds kept. */
	published: string | null;
	/** Playlist IDs of its entries, by entry position. */
	playlists: string[];
};

type Doc = Record<string, unknown>;

export function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

// to_representation of the serializer fields; values come from JSON columns.
const pyStr = (value: unknown) => charField({ allowNull: false }).represent(value as Json) as string;
const pyInt = (value: unknown) => integerField({ allowNull: false }).represent(value as Json);
const pyBool = (value: unknown) => booleanField().represent(value as Json);

/** FloatField: float(value) of a stored number or numeric string. */
function pyFloat(value: unknown): number {
	if (typeof value === "boolean") return value ? 1 : 0;
	if (typeof value === "number") return value;
	const parsed =
		typeof value === "string" && value.trim() !== "" ? Number(value.trim().replaceAll("_", "")) : Number.NaN;
	if (Number.isNaN(parsed)) throw new TypeError(`float() cannot convert ${JSON.stringify(value)}`);
	return parsed;
}

/** ListField: a None item stays None; Python iterates a string by its characters. */
function pyList(value: unknown, item: (entry: unknown) => unknown): unknown[] {
	if (Array.isArray(value)) return value.map((entry) => (entry === null ? null : item(entry)));
	if (typeof value === "string") return [...value].map(item);
	throw new TypeError(`not a list: ${JSON.stringify(value)}`);
}

const RETIRED_VIDEO_STATS = ["view_count", "like_count", "dislike_count", "average_rating"];
const RETIRED_VIDEO_METADATA = new Set([...RETIRED_VIDEO_STATS, "sponsorblock", "stats"]);
const RETIRED_CHANNEL_METADATA = new Set(["channel_subs", "podcasts"]);

function extra(data: Doc, fields: Set<string>): Doc {
	return Object.fromEntries(Object.entries(data).filter(([key]) => !fields.has(key)));
}

// Imported MP4s and stored rows can carry an old index name.
function indexMetadata(metadata: Doc, index: string): Doc {
	return "_index" in metadata ? { ...metadata, _index: index } : metadata;
}

function record(value: unknown, what: string): Doc {
	if (!isRecord(value)) throw new TypeError(`${what} is not an object`);
	return value;
}

function sortedKeys(data: Doc): Doc {
	return Object.fromEntries(Object.entries(data).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
}

/** common/src/helper.py date_parser for the values a record holds: epoch seconds or an ISO string. */
function dateParser(value: unknown): string | null {
	if (value === null || value === undefined) return null;
	if (typeof value === "number") return isoFromEpoch(Math.trunc(value));
	if (typeof value === "string") return /^[0-9]+$/.test(value) ? isoFromEpoch(Number(value)) : value;
	throw new TypeError(`invalid timestamp: ${JSON.stringify(value)}`);
}

/** urllib.parse.quote(value) with its default safe "/". */
export function quote(value: string): string {
	let out = "";
	for (const char of value) {
		if (/[A-Za-z0-9_.~/-]/.test(char)) out += char;
		else
			for (const byte of new TextEncoder().encode(char)) out += `%${byte.toString(16).toUpperCase().padStart(2, "0")}`;
	}
	return out;
}

/** channel_data and _process_channel_wire: the channel inside a processed video document and in search. */
export function channelDocument(row: ChannelRow): Doc {
	const data: Doc = {
		...indexMetadata(extra(record(row.metadata, `channel ${row.id} metadata`), RETIRED_CHANNEL_METADATA), "channel"),
		kind: row.kind,
		channel_id: row.id,
		channel_name: row.name,
		channel_description: row.description,
		channel_active: row.active,
		channel_subscribed: row.subscribed,
		channel_last_refresh: isoFromEpoch(row.lastRefresh),
		channel_overwrites: row.overrides,
	};
	// The source and page come from the row; a YouTube channel has neither, whatever its metadata holds.
	if (row.source !== youtube.name || row.kind !== "channel") {
		data.source = row.source;
		data.channel_kind = legacyKind(row.kind);
		data.channel_url = channelPageUrl(row.id);
	} else for (const key of ["source", "channel_url", "channel_kind"]) delete data[key];
	if (!("channel_tabs" in data)) data.channel_tabs = ["videos"];
	for (const [key, name] of [
		["channel_banner_url", "banner"],
		["channel_thumb_url", "thumb"],
		["channel_tvart_url", "tvart"],
	] as const) {
		data[key] = truthy(data[key]) ? `/media/thumb/channel/${row.id}/${name}.jpg` : null;
	}
	return sortedKeys(data);
}

/** video_data: the stored record with its metadata spread underneath. */
export function videoData({ row, channel: channelRow, published, playlists }: VideoRecord): Doc {
	const metadata = record(row.metadata, `video ${row.id} metadata`);
	const player = {
		...extra(record(metadata.player ?? {}, `video ${row.id} player`), new Set(RETIRED_VIDEO_STATS)),
		duration: row.duration,
		// per-account state: applyWatched overlays it
		watched: false,
	};
	const data: Doc = {
		...indexMetadata(extra(metadata, RETIRED_VIDEO_METADATA), "video"),
		youtube_id: row.id,
		channel: channelDocument(channelRow),
		title: row.title,
		description: row.description,
		published,
		date_downloaded: row.downloadedAt ? Math.trunc(row.downloadedAt.getTime() / 1000) : null,
		vid_last_refresh: row.lastRefresh,
		vid_type: row.videoType,
		active: row.active,
		player,
		media_url: row.mediaUrl,
		media_size: row.mediaSize,
		tags: row.tags,
	};
	if (playlists.length) data.playlist = playlists;
	return data;
}

/**
 * What a video of any source but YouTube says beyond YouTube's fields: its source, its variant, season and episode,
 * until when its source offers it (epoch seconds) and its page there. YouTube videos have none of these keys, so
 * their answers keep the shape they always had.
 */
export function videoSource(row: VideoRow): Doc {
	if (row.source === youtube.name && !copyOwner(row.id)) return {};
	return {
		source: row.source,
		variant: row.variant,
		season: row.season,
		episode: row.episode,
		available_until: row.availableUntil ? Math.trunc(row.availableUntil.getTime() / 1000) : null,
		video_url: videoUrl(row.id),
	};
}

/**
 * The keys videoSource adds, and the failure reason only queue rows carry; stored metadata of the same names never
 * reaches an answer, search's processed documents included.
 */
const VIDEO_SOURCE_KEYS = ["source", "variant", "season", "episode", "available_until", "video_url", "failure_reason"];

/** A processed video document with its source details, taken from the row's columns alone. */
export function videoDocument(entry: VideoRecord, positions?: Positions): Doc {
	const document = processVideo(videoData(entry), positions);
	for (const key of VIDEO_SOURCE_KEYS) delete document[key];
	return sortedKeys({ ...document, ...videoSource(entry.row), kind: videoKinds[entry.channel.kind] });
}

/** Playback positions of an account by video ID (SearchProcess.get_user_progress). */
export type Positions = ReadonlyMap<string, unknown>;

/** _process_video: URLs, dates, duration string, streams, category and the account's playback position. */
export function processVideo(data: Doc, positions?: Positions): Doc {
	const out: Doc = { ...data };
	const videoId = String(data.youtube_id);
	const identity = `${record(data.channel, "channel").channel_id}/${videoId}`;
	out.media_url = `/media/stream/${quote(identity)}.mp4`;
	out.vid_last_refresh = dateParser(data.vid_last_refresh);
	out.published = dateParser(data.published);
	out.vid_thumb_url = `/media/thumb/video/${videoId}.jpg`;
	const player = { ...record(out.player ?? {}, "player") };
	out.player = player;
	if (!("duration_str" in player)) player.duration_str = durationString(Number(player.duration || 0));
	const inner = record("metadata" in data ? data.metadata : {}, "nested metadata");
	if (inner.streams !== undefined && inner.streams !== null) out.streams = inner.streams;
	out.category = "category" in inner ? inner.category : "category" in data ? data.category : [];
	if ("subtitles" in data) {
		const subtitles = data.subtitles;
		if (!Array.isArray(subtitles)) throw new TypeError("subtitles are not a list");
		out.subtitles = subtitles.map((subtitle) => {
			const item = record(subtitle, "subtitle");
			return {
				...item,
				media_url: `/media/subtitle/${identity}.${pyStr(item.lang)}.vtt`,
			};
		});
	} else out.subtitles = [];
	if (!("playlist" in out)) out.playlist = [];
	if (positions?.size) {
		const position = positions.get(videoId);
		const duration = player.duration;
		if (truthy(position) && truthy(duration)) {
			player.progress = (100 * Number(position)) / Number(duration);
			player.position = position;
		}
	}
	return sortedKeys(out);
}

/** apply_watched: the account's watched state and date, from its watch stamps by video ID. */
export function applyWatched(documents: Doc[], stamps: ReadonlyMap<string, number>): void {
	for (const document of documents) {
		if (!document.youtube_id || !("player" in document)) continue;
		const player = record(document.player, "player");
		const stamp = stamps.get(String(document.youtube_id));
		player.watched = stamp !== undefined;
		if (stamp === undefined) delete player.watched_date;
		else player.watched_date = stamp;
	}
}

// DRF serializer fields: a missing key is null where the field allows null, skipped where it is optional,
// and a KeyError (500) where it is required; a present null stays null.
type FieldOptions = { required?: boolean; allowNull?: boolean };

function put(out: Doc, data: Doc, name: string, convert: (value: unknown) => unknown, options: FieldOptions = {}) {
	if (!Object.hasOwn(data, name)) {
		if (options.allowNull) out[name] = null;
		else if (options.required === false) return;
		else throw new TypeError(`KeyError: '${name}'`);
		return;
	}
	const value = data[name];
	out[name] = value === null ? null : convert(value);
}

const asIs = (value: unknown) => value;
const strings = (value: unknown) => pyList(value, pyStr);

function many(convert: (item: Doc) => Doc) {
	return (value: unknown) => {
		if (!Array.isArray(value)) throw new TypeError("not a list");
		return value.map((item) => convert(record(item, "list item")));
	};
}

/** PlayerSerializer */
export function serializePlayer(player: Doc): PlayerWire {
	const out: Doc = {};
	put(out, player, "watched", pyBool);
	put(out, player, "watched_date", pyInt, { required: false });
	put(out, player, "duration", pyInt);
	put(out, player, "duration_str", pyStr);
	put(out, player, "progress", pyFloat, { required: false });
	put(out, player, "position", pyFloat, { required: false });
	return out as PlayerWire;
}

function serializeStream(stream: Doc): Doc {
	const out: Doc = {};
	put(out, stream, "bitrate", pyInt);
	put(out, stream, "codec", pyStr);
	put(out, stream, "height", pyInt, { required: false });
	put(out, stream, "index", pyInt);
	put(out, stream, "type", asIs);
	put(out, stream, "width", pyInt, { required: false });
	return out;
}

function serializeSubtitle(subtitle: Doc): Doc {
	const out: Doc = {};
	put(out, subtitle, "ext", asIs);
	put(out, subtitle, "lang", pyStr);
	put(out, subtitle, "media_url", pyStr);
	put(out, subtitle, "name", pyStr);
	put(out, subtitle, "source", asIs);
	put(out, subtitle, "url", pyStr, { allowNull: true });
	return out;
}

/** VideoSerializer of a processed document, with the channel as the channel routes answer it. */
export function serializeVideo(document: Doc, channelWire: ChannelWire): VideoWire {
	const out: Doc = {};
	put(out, document, "active", pyBool);
	put(out, document, "available_until", pyInt, { required: false });
	put(out, document, "category", strings);
	out.channel = channelWire;
	out.kind = document.kind;
	put(out, document, "date_downloaded", pyInt, { allowNull: true });
	put(out, document, "description", pyStr, { allowNull: true });
	put(out, document, "episode", pyInt, { required: false });
	put(out, document, "media_size", pyInt);
	put(out, document, "media_url", pyStr);
	put(out, document, "player", (value) => serializePlayer(record(value, "player")));
	put(out, document, "playlist", strings, { required: false });
	put(out, document, "published", pyStr, { allowNull: true });
	put(out, document, "season", pyInt, { required: false });
	put(out, document, "source", pyStr, { required: false });
	put(out, document, "streams", many(serializeStream));
	put(out, document, "subtitle_failures", strings, { required: false });
	put(out, document, "subtitles", many(serializeSubtitle), { required: false });
	put(out, document, "tags", strings);
	put(out, document, "title", pyStr);
	put(out, document, "vid_last_refresh", pyStr);
	put(out, document, "vid_thumb_url", pyStr);
	put(out, document, "variant", pyStr, { required: false });
	put(out, document, "vid_type", asIs);
	put(out, document, "video_url", pyStr, { required: false });
	put(out, document, "youtube_id", pyStr);
	return out as VideoWire;
}
