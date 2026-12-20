import { and, asc, eq, inArray, type SQL, sql } from "drizzle-orm";
import { unionAll } from "drizzle-orm/pg-core";
import type { AppDatabase } from "../../shared/db/client.ts";
import { channel, subtitleFragment, video } from "../../shared/db/schema/index.ts";
import {
	anyLexeme,
	bestRanked,
	icontains,
	iexact,
	rankedMatch,
	searchQuery,
	searchRank,
	searchVector,
	webMatch,
} from "../../shared/db/search.ts";
import { round } from "../../shared/lib/python.ts";

// The video and subtitle parts of Django's search (common/src/searching.py), for features/search.
// Search is not follow-scoped: any account finds any indexed video.

export type VideoSearchFilters = {
	state?: SQL;
	web?: boolean;
	videoTypes?: string[];
	active?: boolean;
	channel?: string;
};
export type RankedVideo = { id: string; score: number };

/**
 * Ranked video IDs for search terms (_search_videos with _search): exact ID 4, exact title 3, title or
 * description prefix 2, otherwise full-text rank plus trigram similarity; at most 30. Without terms,
 * the first 30 by title, each scored 1.
 */
export async function searchVideos(
	db: AppDatabase,
	{ terms, filters = {}, fuzzy = true }: { terms: string; filters?: VideoSearchFilters; fuzzy?: boolean },
): Promise<RankedVideo[]> {
	const conditions: SQL[] = filters.state ? [filters.state] : [];
	if (filters.videoTypes) conditions.push(inArray(video.videoType, filters.videoTypes));
	if (filters.active !== undefined) conditions.push(eq(video.active, filters.active));
	if (filters.channel) conditions.push(icontains(channel.name, filters.channel));
	const base = db
		.select({ id: video.id, score: sql<number>`1` })
		.from(video)
		.innerJoin(channel, eq(channel.id, video.channelId));
	if (!terms) {
		const rows = await base
			.where(conditions.length ? and(...conditions) : undefined)
			.orderBy(asc(video.title), asc(video.id))
			.limit(30);
		return rows.map((row) => ({ id: row.id, score: 1 }));
	}
	const match = rankedMatch({ id: video.id, fields: [video.title, video.description], terms, fuzzy });
	const read = (where: SQL, order: SQL) =>
		db
			.select({ id: video.id, score: match.score })
			.from(video)
			.innerJoin(channel, eq(channel.id, video.channelId))
			.where(and(...conditions, where))
			.orderBy(order, asc(video.id))
			.limit(30);
	if (filters.web) {
		const rows = await read(webMatch([video.title, video.description], terms), sql`${match.score} desc`);
		return rows.map((row) => ({ ...row, score: Number(row.score) || 0 }));
	}
	const indexed = await read(match.indexed, sql`${match.score} desc`);
	const partial = await read(match.partial, match.nearest);
	return bestRanked([indexed, partial], (row) => ({ score: Number(row.score) || 0, id: row.id })).map((row) => ({
		id: row.id,
		score: Number(row.score) || 0,
	}));
}

export type SubtitleSearchFilters = {
	web?: boolean;
	videoTypes?: string[];
	lang?: string;
	source?: string;
	channel?: string;
};

export type SubtitleResult = {
	youtube_id: string;
	subtitle_lang: string;
	subtitle_source: string;
	subtitle_line: string;
	subtitle_start: string;
	subtitle_end: string;
	subtitle_fragment_id: string;
	title: string;
	subtitle_channel: string;
	subtitle_channel_id: string;
	kind?: "series" | "films";
	_index: "subtitle";
	_score: number;
};

/** html.escape(value) */
function htmlEscape(value: string): string {
	return value
		.replaceAll("&", "&amp;")
		.replaceAll("<", "&lt;")
		.replaceAll(">", "&gt;")
		.replaceAll('"', "&quot;")
		.replaceAll("'", "&#x27;");
}

function timestamp(seconds: number): string {
	let rest = round(seconds * 1000);
	const hours = Math.floor(rest / 3600000);
	rest -= hours * 3600000;
	const minutes = Math.floor(rest / 60000);
	rest -= minutes * 60000;
	const whole = Math.floor(rest / 1000);
	const pad = (value: number, width = 2) => String(value).padStart(width, "0");
	return `${pad(hours)}:${pad(minutes)}:${pad(whole)}.${pad(rest - whole * 1000, 3)}`;
}

/**
 * Subtitle fragments for full-text search (_search_subtitles), matches highlighted; at most 30.
 *
 * Django matches a rank above 0 or text__icontains and orders by rank, video, language and position. Like
 * rankedMatch, the match is split into two index-backed reads: rows sharing a lexeme with the terms (subtitle_text_fts)
 * or containing them (subtitle_text_upper_trgm), and, only for queries that rank every other non-empty fragment 1e-20,
 * the first other matches in subtitle_fragment_order_idx order. PostgreSQL merges both, so ties order by its collation.
 */
export async function searchSubtitles(
	db: AppDatabase,
	{ terms, filters = {} }: { terms: string; filters?: SubtitleSearchFilters },
): Promise<SubtitleResult[]> {
	const conditions: SQL[] = [];
	if (filters.videoTypes) conditions.push(inArray(video.videoType, filters.videoTypes));
	if (filters.lang) conditions.push(iexact(subtitleFragment.language, filters.lang));
	if (filters.source) conditions.push(iexact(subtitleFragment.source, filters.source));
	if (filters.channel) conditions.push(icontains(channel.name, filters.channel));
	const rank = terms ? searchRank([subtitleFragment.text], terms) : sql<number>`1`;
	const read = (where: SQL | undefined, order: SQL[]) =>
		db
			.select({
				fragment: subtitleFragment,
				title: video.title,
				kind: channel.kind,
				channelName: channel.name,
				channelId: video.channelId,
				rank: sql<number>`${rank}`.as("rank"),
			})
			.from(subtitleFragment)
			.innerJoin(video, eq(video.id, subtitleFragment.videoId))
			.innerJoin(channel, eq(channel.id, video.channelId))
			.where(and(...conditions, where))
			.orderBy(...order)
			.limit(30);
	const order = [asc(subtitleFragment.videoId), asc(subtitleFragment.language), asc(subtitleFragment.position)];
	let rows: Awaited<ReturnType<typeof read>>;
	if (filters.web) {
		rows = await read(webMatch([subtitleFragment.text], terms), [sql`${rank} desc`, ...order]);
	} else if (terms) {
		const contains = icontains(subtitleFragment.text, terms);
		const matched = sql`(${rank} > 0 or ${contains})`;
		const found = sql`(${searchVector([subtitleFragment.text])} @@ ${anyLexeme(terms)} or ${contains})`;
		// The english configuration lowercases every lexeme, so no query matches 'X' (see rankedMatch).
		const partial = sql`ts_rank('X'::tsvector, ${searchQuery(terms)}) > 0 and not coalesce(${found}, false) and ${matched}`;
		rows = await unionAll(read(sql`${found} and ${matched}`, [sql`${rank} desc`, ...order]), read(partial, order))
			.orderBy(sql`"rank" desc`, sql`"video_id"`, sql`"language"`, sql`"position"`)
			.limit(30);
	} else {
		rows = await read(undefined, order);
	}
	const highlight = terms ? new RegExp(htmlEscape(terms).replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "giu") : undefined;
	return rows.map(({ fragment, title, kind, channelName, channelId, rank: value }) => {
		let line = htmlEscape(fragment.text);
		if (highlight) line = line.replace(highlight, (match) => `<span class="settings-current">${match}</span>`);
		return {
			youtube_id: fragment.videoId,
			subtitle_lang: fragment.language,
			subtitle_source: fragment.source,
			subtitle_line: line,
			subtitle_start: timestamp(fragment.start),
			subtitle_end: timestamp(fragment.end),
			subtitle_fragment_id: `${fragment.videoId}-${fragment.language}-${fragment.position}`,
			title,
			subtitle_channel: channelName,
			subtitle_channel_id: channelId,
			...(kind !== "channel" && { kind }),
			_index: "subtitle",
			_score: Number(value) || 1,
		};
	});
}
