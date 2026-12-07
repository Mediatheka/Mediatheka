import { and, asc, eq, type SQL, sql } from "drizzle-orm";
import type { AppDatabase } from "../../shared/db/client.ts";
import { channel, subtitleFragment, video } from "../../shared/db/schema/index.ts";
import { bestRanked, icontains, iexact, rankedMatch, searchRank } from "../../shared/db/search.ts";
import { round } from "../../shared/lib/python.ts";

// The video and subtitle parts of Django's search (common/src/searching.py), for features/search.
// Search is not follow-scoped: any account finds any indexed video.

export type VideoSearchFilters = { active?: boolean; channel?: string };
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
	const conditions: SQL[] = [];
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
	const indexed = await read(match.indexed, sql`${match.score} desc`);
	const partial = await read(match.partial, match.nearest);
	return bestRanked([indexed, partial], (row) => ({ score: Number(row.score) || 0, id: row.id })).map((row) => ({
		id: row.id,
		score: Number(row.score) || 0,
	}));
}

export type SubtitleSearchFilters = { lang?: string; source?: string; channel?: string };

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

/** Subtitle fragments for full-text search (_search_subtitles), matches highlighted; at most 30. */
export async function searchSubtitles(
	db: AppDatabase,
	{ terms, filters = {} }: { terms: string; filters?: SubtitleSearchFilters },
): Promise<SubtitleResult[]> {
	const conditions: SQL[] = [];
	if (filters.lang) conditions.push(iexact(subtitleFragment.language, filters.lang));
	if (filters.source) conditions.push(iexact(subtitleFragment.source, filters.source));
	if (filters.channel) conditions.push(icontains(channel.name, filters.channel));
	const rank = terms ? searchRank([subtitleFragment.text], terms) : sql<number>`1`;
	if (terms) conditions.push(sql`(${rank} > 0 or ${icontains(subtitleFragment.text, terms)})`);
	const order = [asc(subtitleFragment.videoId), asc(subtitleFragment.language), asc(subtitleFragment.position)];
	const rows = await db
		.select({
			fragment: subtitleFragment,
			title: video.title,
			channelName: channel.name,
			channelId: video.channelId,
			rank,
		})
		.from(subtitleFragment)
		.innerJoin(video, eq(video.id, subtitleFragment.videoId))
		.innerJoin(channel, eq(channel.id, video.channelId))
		.where(conditions.length ? and(...conditions) : undefined)
		.orderBy(...(terms ? [sql`${rank} desc`, ...order] : order))
		.limit(30);
	const highlight = terms ? new RegExp(htmlEscape(terms).replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "giu") : undefined;
	return rows.map(({ fragment, title, channelName, channelId, rank: value }) => {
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
			_index: "subtitle",
			_score: Number(value) || 1,
		};
	});
}
