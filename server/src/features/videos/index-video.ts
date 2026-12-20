import { eq, sql } from "drizzle-orm";
import type { Database, Executor } from "../../shared/db/client.ts";
import { channel, video } from "../../shared/db/schema/index.ts";
import { requireSameSource, sourceName } from "../../shared/sources/index.ts";
import { isRecord } from "./wire.ts";

// common/src/domain.py save_video: stores a video document built by a download, rescan or refresh.
// Building the document (yt-dlp metadata, streams, subtitles, archive tags) belongs to download processing and archive maintenance.

/** What a source with a catalog says of a video beyond YouTube's fields; each has its own column. */
export const SOURCE_DETAILS = ["variant", "season", "episode", "available_until"] as const;

const VIDEO_FIELDS = new Set([
	"youtube_id",
	"channel",
	"title",
	"description",
	"published",
	"date_downloaded",
	"vid_last_refresh",
	"vid_type",
	"active",
	"player",
	"media_url",
	"media_size",
	"tags",
	"playlist",
	...SOURCE_DETAILS,
]);
const RETIRED_VIDEO_STATS = ["view_count", "like_count", "dislike_count", "average_rating"];
const RETIRED_VIDEO_METADATA = [...RETIRED_VIDEO_STATS, "sponsorblock", "stats"];

export type VideoDocument = Record<string, unknown> & { youtube_id: string; channel: { channel_id: string } };

function without(data: Record<string, unknown>, fields: Iterable<string>): Record<string, unknown> {
	const drop = new Set(fields);
	return Object.fromEntries(Object.entries(data).filter(([key]) => !drop.has(key)));
}

function get(data: Record<string, unknown>, key: string, fallback: unknown): unknown {
	return Object.hasOwn(data, key) ? data[key] : fallback;
}

/**
 * domain._date as a timestamptz literal: epoch seconds (also as a digit string) or an ISO 8601 string,
 * read as UTC without an offset; null for null or false.
 */
export function timestampLiteral(value: unknown): string | null {
	if (value === null || value === undefined || value === false) return null;
	if (value instanceof Date) return value.toISOString();
	if (typeof value === "number") return new Date(value * 1000).toISOString();
	if (typeof value !== "string") throw new TypeError(`not a date: ${JSON.stringify(value)}`);
	if (/^\s*[0-9]+\s*$/.test(value)) return new Date(Number(value.trim()) * 1000).toISOString();
	const match =
		/^(\d{4}-\d{2}-\d{2})(?:[T ](\d{2}(?::?\d{2}(?::?\d{2}(?:[.,]\d{1,6})?)?)?))?(Z|[+-]\d{2}(?::?\d{2})?)?$/.exec(
			value,
		);
	if (!match) throw new RangeError(`Invalid isoformat string: '${value}'`);
	const [, date, time, offset] = match;
	return `${date}T${time ?? "00:00:00"}${offset ?? "+00:00"}`;
}

function nullable<T>(value: unknown, check: (value: unknown) => value is T, name: string): T | null {
	if (value === null || check(value)) return value;
	throw new TypeError(`${name} is not valid: ${JSON.stringify(value)}`);
}

const isText = (value: unknown): value is string => typeof value === "string" && value.length <= 32;
const isCount = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;

/** The source detail columns a document sets; one that leaves a detail out keeps the stored value. */
function sourceDetails(data: Record<string, unknown>) {
	const has = (key: (typeof SOURCE_DETAILS)[number]) => Object.hasOwn(data, key);
	const until = has("available_until")
		? timestampLiteral(nullable(data.available_until, isCount, "available_until"))
		: null;
	return {
		...(has("variant") ? { variant: nullable(data.variant, isText, "variant") } : {}),
		...(has("season") ? { season: nullable(data.season, isCount, "season") } : {}),
		...(has("episode") ? { episode: nullable(data.episode, isCount, "episode") } : {}),
		...(has("available_until") ? { availableUntil: until === null ? null : sql`${until}::timestamptz` } : {}),
	};
}

function isPodcast(channelMetadata: unknown, videoId: string): boolean {
	const podcasts = isRecord(channelMetadata) ? channelMetadata.podcasts : undefined;
	const playlists = isRecord(podcasts) ? podcasts.playlists : undefined;
	if (!Array.isArray(playlists)) return false;
	return playlists.some((list) => isRecord(list) && Array.isArray(list.video_ids) && list.video_ids.includes(videoId));
}

/**
 * Creates or updates a video from its document; the channel must be indexed. The podcast mark comes
 * from the channel's last podcast lookup, read under the channel lock so a newer lookup wins.
 */
export async function indexVideo(database: Database, data: VideoDocument): Promise<typeof video.$inferSelect> {
	requireSameSource(data.youtube_id, data.channel.channel_id);
	return database.transaction(async ({ db }: Executor) => {
		const [owner] = await db
			.select({ id: channel.id, metadata: channel.metadata })
			.from(channel)
			.where(eq(channel.id, data.channel.channel_id))
			.for("no key update");
		if (!owner) throw new Error(`channel ${data.channel.channel_id} is not indexed`);
		const player = get(data, "player", {});
		if (!isRecord(player)) throw new TypeError("player is not an object");
		const metadata = without(data, [...VIDEO_FIELDS, ...RETIRED_VIDEO_METADATA]);
		if ("_index" in metadata) metadata._index = "video";
		metadata.player = without(player, [...RETIRED_VIDEO_STATS, "duration", "watched", "watched_date"]);
		const published = timestampLiteral(get(data, "published", null));
		const downloaded = timestampLiteral(get(data, "date_downloaded", null));
		const values = {
			channelId: owner.id,
			title: get(data, "title", "") as string,
			description: get(data, "description", "") as string | null,
			published: published === null ? null : sql`${published}::timestamptz`,
			downloadedAt: downloaded === null ? null : sql`${downloaded}::timestamptz`,
			lastRefresh: get(data, "vid_last_refresh", 0) as number,
			videoType: get(data, "vid_type", "videos") as string,
			podcast: isPodcast(owner.metadata, data.youtube_id),
			active: get(data, "active", true) as boolean,
			duration: get(player, "duration", 0) as number,
			mediaUrl: get(data, "media_url", "") as string,
			mediaSize: get(data, "media_size", 0) as number,
			tags: get(data, "tags", []),
			metadata,
			...sourceDetails(data),
		};
		const [row] = await db
			.insert(video)
			.values({ id: data.youtube_id, source: sourceName(data.youtube_id), ...values })
			.onConflictDoUpdate({ target: video.id, set: values })
			.returning();
		if (!row) throw new Error(`video ${data.youtube_id} was not stored`);
		return row;
	});
}
