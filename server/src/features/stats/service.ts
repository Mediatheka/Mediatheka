import { and, asc, desc, eq, exists, inArray, ne, or, type SQL, sql } from "drizzle-orm";
import type { AppDatabase } from "../../shared/db/client.ts";
import { channel, download, playlist, playlistEntry, video, videoWatch } from "../../shared/db/schema/index.ts";
import { durationString } from "../../shared/lib/format.ts";
import { followedChannels, libraryVideoOwners } from "../channels/index.ts";
import type {
	BiggestChannelItem,
	BiggestChannelPage,
	BiggestQuery,
	ChannelStats,
	DownloadHistItem,
	DownloadStats,
	PlaylistStats,
	VideoStats,
	VideoStatsItem,
	WatchStats,
} from "./schema.ts";

// django:stats/src/aggs.py. Every aggregation runs in PostgreSQL with one query per answer, and covers only
// films and what the account follows (common/src/visibility.py): stats are follow-scoped for admins too, except the
// download queue, which admins see whole.

const VIDEO_TYPES = ["videos", "shorts", "streams"] as const;
const BIGGEST_PAGE_SIZE = 30;

/** count(*) or count(*) FILTER (WHERE …), as a number. */
function countWhere(filter?: SQL) {
	return (filter ? sql`count(*) filter (where ${filter})` : sql`count(*)`).mapWith(Number);
}

/** sum(column) [FILTER (WHERE …)], 0 for no rows, as a number (sums of bigint arrive as numeric text). */
function sumWhere(column: SQL.Aliased | typeof video.duration | typeof video.mediaSize, filter?: SQL) {
	const total = filter ? sql`sum(${column}) filter (where ${filter})` : sql`sum(${column})`;
	return sql`coalesce(${total}, 0)`.mapWith(Number);
}

function libraryVideos(db: AppDatabase, userId: number): SQL {
	return inArray(video.channelId, libraryVideoOwners(db, userId));
}

/** Count, size and duration of the library videos, optionally of a subset. */
function videoTotals(filter?: SQL) {
	return {
		count: countWhere(filter),
		size: sumWhere(video.mediaSize, filter),
		duration: sumWhere(video.duration, filter),
	};
}

// _video_stats(): Python's int() truncates the summed float duration.
function videoItem(totals: { count: number; size: number; duration: number }): VideoStatsItem {
	const duration = Math.trunc(totals.duration);
	return {
		doc_count: totals.count,
		media_size: Math.trunc(totals.size),
		duration,
		duration_str: durationString(duration),
	};
}

export async function videoStats(db: AppDatabase, userId: number): Promise<VideoStats> {
	const [row] = await db
		.select({
			all: videoTotals(),
			videos: videoTotals(eq(video.videoType, "videos")),
			shorts: videoTotals(eq(video.videoType, "shorts")),
			streams: videoTotals(eq(video.videoType, "streams")),
			activeTrue: videoTotals(eq(video.active, true)),
			activeFalse: videoTotals(eq(video.active, false)),
		})
		.from(video)
		.where(libraryVideos(db, userId));
	if (!row) throw new Error("an aggregate query returned no row");
	return {
		...videoItem(row.all),
		type_videos: videoItem(row.videos),
		type_shorts: videoItem(row.shorts),
		type_streams: videoItem(row.streams),
		active_true: videoItem(row.activeTrue),
		active_false: videoItem(row.activeFalse),
	};
}

export async function channelStats(db: AppDatabase, userId: number): Promise<ChannelStats> {
	const [row] = await db
		.select({
			doc_count: countWhere(),
			active_true: countWhere(eq(channel.active, true)),
			active_false: countWhere(eq(channel.active, false)),
			subscribed_true: countWhere(eq(channel.subscribed, true)),
			subscribed_false: countWhere(eq(channel.subscribed, false)),
		})
		.from(channel)
		.where(and(ne(channel.kind, "films"), inArray(channel.id, followedChannels(db, userId))));
	if (!row) throw new Error("an aggregate query returned no row");
	return row;
}

export async function playlistStats(db: AppDatabase, userId: number): Promise<PlaylistStats> {
	const followed = followedChannels(db, userId);
	// library_playlists(): an owned playlist by its owner channel, a custom (ownerless) one by holding at least
	// one video of a followed channel.
	const holdsFollowedVideo = exists(
		db
			.select({ one: sql`1` })
			.from(playlistEntry)
			.where(
				and(
					eq(playlistEntry.playlistId, playlist.id),
					inArray(
						playlistEntry.videoId,
						db.select({ id: video.id }).from(video).where(inArray(video.channelId, followed)),
					),
				),
			),
	);
	const [row] = await db
		.select({
			doc_count: countWhere(),
			active_true: countWhere(eq(playlist.active, true)),
			active_false: countWhere(eq(playlist.active, false)),
			subscribed_false: countWhere(eq(playlist.subscribed, false)),
			subscribed_true: countWhere(eq(playlist.subscribed, true)),
		})
		.from(playlist)
		.where(
			or(
				and(ne(playlist.channelId, ""), inArray(playlist.channelId, followed)),
				and(eq(playlist.channelId, ""), holdsFollowedVideo),
			),
		);
	if (!row) throw new Error("an aggregate query returned no row");
	return row;
}

/** The download queue: admins see all of it, other accounts the queue of channels they follow. */
export async function downloadStats(db: AppDatabase, userId: number, isAdmin: boolean): Promise<DownloadStats> {
	const pending = eq(download.status, "pending");
	const [row] = await db
		.select({
			pending: countWhere(pending),
			ignore: countWhere(eq(download.status, "ignore")),
			...Object.fromEntries(
				VIDEO_TYPES.map((type) => [`pending_${type}`, countWhere(and(pending, eq(download.videoType, type)))]),
			),
		})
		.from(download)
		.where(isAdmin ? undefined : inArray(download.channelId, followedChannels(db, userId)));
	if (!row) throw new Error("an aggregate query returned no row");
	return row as DownloadStats;
}

export async function watchStats(db: AppDatabase, userId: number): Promise<WatchStats> {
	const watched = exists(
		db
			.select({ one: sql`1` })
			.from(videoWatch)
			.where(and(eq(videoWatch.userId, userId), eq(videoWatch.videoId, video.id))),
	);
	const [row] = await db
		.select({
			items: countWhere(),
			duration: sumWhere(video.duration),
			watchedItems: countWhere(watched),
			watchedDuration: sumWhere(video.duration, watched),
			unwatchedItems: countWhere(sql`not ${watched}`),
			unwatchedDuration: sumWhere(video.duration, sql`not ${watched}`),
		})
		.from(video)
		.where(libraryVideos(db, userId));
	if (!row) throw new Error("an aggregate query returned no row");
	const total = Math.trunc(row.duration);
	const part = (seconds: number, items: number) => {
		const duration = Math.trunc(seconds);
		return { duration, duration_str: durationString(duration), progress: total ? duration / total : 0, items };
	};
	return {
		total: { duration: total, duration_str: durationString(total), items: row.items },
		unwatched: part(row.unwatchedDuration, row.unwatchedItems),
		watched: part(row.watchedDuration, row.watchedItems),
	};
}

/**
 * Downloads per day of the last week, newest first. Days are dates in Django's TIME_ZONE (timeZone), counted
 * from the local date of now minus seven days, as downloaded_at__date and TruncDate do. With every, each day of
 * the range is listed, days without downloads at zero, so the first entry is today in timeZone: the start page
 * charts those days and needs no date of its own, which could differ from the server's near midnight.
 */
export async function downloadHistory(
	db: AppDatabase,
	userId: number,
	timeZone: string,
	now: Date,
	days = 7,
	every = false,
): Promise<DownloadHistItem[]> {
	const day = sql`(${video.downloadedAt} at time zone ${timeZone})::date`;
	const start = sql`(${now.toISOString()}::timestamptz at time zone ${timeZone})::date - ${days}::integer`;
	const rows = await db
		.select({
			date: sql<string>`to_char(${day}, 'YYYY-MM-DD')`,
			count: countWhere(),
			media_size: sumWhere(video.mediaSize),
		})
		.from(video)
		.where(and(libraryVideos(db, userId), sql`${day} >= ${start}`))
		// By output position: each repetition of day would bind its own time zone parameter, which PostgreSQL
		// does not recognise as the same expression. The ISO date text sorts like the date.
		.groupBy(sql`1`)
		.orderBy(sql`1 desc`);
	const counted = rows.map((row) => ({ ...row, media_size: Math.trunc(row.media_size) }));
	if (!every) return counted;
	// en-CA writes YYYY-MM-DD.
	const today = new Intl.DateTimeFormat("en-CA", {
		timeZone,
		year: "numeric",
		month: "2-digit",
		day: "2-digit",
	}).format(now);
	const byDate = new Map(counted.map((row) => [row.date, row]));
	return Array.from({ length: days + 1 }, (_, back) => {
		const date = new Date(`${today}T00:00:00Z`);
		date.setUTCDate(date.getUTCDate() - back);
		const iso = date.toISOString().slice(0, 10);
		return byDate.get(iso) ?? { date: iso, count: 0, media_size: 0 };
	});
}

/**
 * The library's channels by video count, duration, size or name (ties by channel ID), 30 at most. With a page
 * the answer is that page of 30 with the total channel count, as Django's BiggestChannel does.
 */
export async function biggestChannels(
	db: AppDatabase,
	userId: number,
	query: BiggestQuery,
): Promise<BiggestChannelItem[] | BiggestChannelPage> {
	const totals = videoTotals();
	const sortKey = {
		name: sql`${channel.name}`,
		doc_count: totals.count,
		duration: totals.duration,
		media_size: totals.size,
	}[query.order];
	const where = and(inArray(video.channelId, followedChannels(db, userId)), ne(channel.kind, "films"));
	const rows = await db
		.select({ id: video.channelId, name: channel.name, kind: channel.kind, ...totals })
		.from(video)
		.innerJoin(channel, eq(channel.id, video.channelId))
		.where(where)
		.groupBy(video.channelId, channel.name, channel.kind)
		.orderBy(query.direction === "desc" ? desc(sortKey) : asc(sortKey), asc(video.channelId))
		.offset(query.page === undefined ? 0 : (query.page - 1) * BIGGEST_PAGE_SIZE)
		.limit(BIGGEST_PAGE_SIZE);
	const items = rows.map((row) => {
		const duration = Math.trunc(row.duration);
		return {
			id: row.id,
			name: row.name,
			...(row.kind === "series" && { kind: "series" as const }),
			doc_count: row.count,
			duration,
			duration_str: durationString(row.duration),
			media_size: Math.trunc(row.size),
		};
	});
	if (query.page === undefined) return items;
	const [counted] = await db
		.select({ total: sql`count(distinct ${video.channelId})`.mapWith(Number) })
		.from(video)
		.innerJoin(channel, eq(channel.id, video.channelId))
		.where(where);
	return { data: items, total: counted?.total ?? 0, page_size: BIGGEST_PAGE_SIZE };
}
