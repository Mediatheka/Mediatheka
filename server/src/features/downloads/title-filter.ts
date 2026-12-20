import { type SQL, sql } from "drizzle-orm";
import { z } from "zod";
import type { Database } from "../../shared/db/client.ts";
import { MAX_RESULTS } from "../../shared/lib/pagination.ts";
import { matchChannelTitles } from "../../shared/lib/title-match.ts";
import { companions } from "../../shared/storage/library.ts";
import { deleteAndIgnore } from "./delete-and-ignore.ts";
import { joined } from "./downloader.ts";
import { GLOBAL_TITLE_FILTER, globalTitleFilter } from "./global-filter.ts";
import { IGNORE_GLOBAL_TITLE_FILTER, IGNORE_TITLE_FILTER } from "./schema.ts";
import { contains } from "./service.ts";
import { TitleFilterFileError, withTitleFilterFiles } from "./title-filter-files.ts";

/** Titles the client receives per request; the whole scope is only ever counted. */
export const TITLE_PAGE_SIZE = 50;

/** The longest search a titles request takes; the pages' search fields stop there. */
export const TITLE_SEARCH_MAX = 200;

/** What a titles request asks for: the draft pattern, the page's own search, and which page of the result. */
export const titleFilterQuery = z.object({
	pattern: z.string(),
	search: z.string().max(TITLE_SEARCH_MAX).default(""),
	page: z.number().int().min(1).default(1),
	only_matching: z.boolean().default(false),
	/** With the archived matches Apply would delete, for the confirmation. */
	targets: z.boolean().default(false),
});

const titleRow = z.object({
	id: z.string(),
	title: z.string(),
	status: z.enum(["archived", "pending", "ignore"]),
	published: z.string().nullable(),
	ignore_reason: z.string().nullable(),
	channel_id: z.string(),
	channel_name: z.string().nullable(),
	channel_indexed: z.boolean(),
});

/** A queue row's published value, a date or Unix seconds, as YYYY-MM-DD; SQL, so both ways of paging sort alike. */
const QUEUE_DAY = sql`CASE
	WHEN d.metadata->>'published' ~ '^\\d{4}-\\d{2}-\\d{2}' THEN left(d.metadata->>'published', 10)
	WHEN d.metadata->>'published' ~ '^\\d{1,11}(\\.\\d+)?$'
		THEN to_char(to_timestamp((d.metadata->>'published')::double precision) AT TIME ZONE 'UTC', 'YYYY-MM-DD')
	END`;

/**
 * The titles of one channel, or of every channel without a channel ID: archived videos and the queue's pending
 * and ignored rows, newest first. One statement sees both tables at the same instant.
 */
function scopeTitles(channelId: string | undefined): SQL {
	const ofChannel = (column: SQL) => (channelId === undefined ? sql`TRUE` : sql`${column} = ${channelId}`);
	// A queue row of an archived video is the same video, so the archived row stands for both. Across channels
	// the video ID alone decides: a queue row can lack its channel ID (a members-only row found without one).
	const byChannel = channelId === undefined ? sql`` : sql`AND v.channel_id = d.channel_id`;
	return sql`(
		SELECT t.id, t.title, t.status, t.published, t.ignore_reason, t.channel_id,
			coalesce(c.name, t.stored_name) AS channel_name, c.id IS NOT NULL AS channel_indexed
		FROM (
			SELECT id, title, 'archived' AS status, to_char(published AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS published,
				NULL::text AS ignore_reason, channel_id, NULL::text AS stored_name FROM video WHERE ${ofChannel(sql`channel_id`)}
			UNION ALL
			SELECT d.id, d.title, d.status, ${QUEUE_DAY}, d.metadata->>'ignore_reason', d.channel_id,
				nullif(d.metadata->>'channel_name', '')
				FROM download d WHERE ${ofChannel(sql`d.channel_id`)} AND d.status IN ('pending', 'ignore')
				AND NOT EXISTS (SELECT 1 FROM video v WHERE v.id = d.id ${byChannel})
		) t LEFT JOIN channel c ON c.id = t.channel_id
	) s`;
}

const NEWEST_FIRST = sql`ORDER BY s.published DESC NULLS LAST, s.id`;

/**
 * A scope's titles marked against a draft pattern: one page for the client, counts over the whole scope
 * whatever the search finds, and on request the archived matches, at most MAX_RESULTS of them. Without a
 * pattern nothing can match, so the database pages and counts; with one the server reads and matches the
 * whole scope, because PCRE2 runs here and the counts need every title.
 */
export async function filterTitles(
	database: Database,
	channelId: string | undefined,
	query: z.infer<typeof titleFilterQuery>,
	signal?: AbortSignal,
) {
	const scope = scopeTitles(channelId);
	const needle = query.search.trim();
	const lastPage = (found: number) => Math.min(query.page, Math.max(1, Math.ceil(found / TITLE_PAGE_SIZE)));
	if (!query.pattern) {
		const like = contains(needle);
		// Within one channel the search reads titles only: its name would find every row.
		const searched = !needle
			? sql`TRUE`
			: channelId === undefined
				? sql`(s.title ILIKE ${like} OR s.channel_name ILIKE ${like})`
				: sql`s.title ILIKE ${like}`;
		const [counted] = await database.rows(sql`
			SELECT count(*)::int AS total, count(DISTINCT s.channel_id)::int AS channels,
				(count(*) FILTER (WHERE ${searched}))::int AS found FROM ${scope}
		`);
		const found = query.only_matching ? 0 : Number(counted?.found ?? 0);
		const page = lastPage(found);
		const rows = found
			? await database.rows(sql`
				SELECT * FROM ${scope} WHERE ${searched} ${NEWEST_FIRST}
				LIMIT ${TITLE_PAGE_SIZE} OFFSET ${(page - 1) * TITLE_PAGE_SIZE}
			`)
			: [];
		return {
			rows: rows.map((row) => ({ ...titleRow.parse(row), match: null })),
			page,
			page_size: TITLE_PAGE_SIZE,
			found,
			total: Number(counted?.total ?? 0),
			matches: 0,
			archived_matches: 0,
			channels: Number(counted?.channels ?? 0),
			matching_channels: 0,
			...(query.targets ? { targets: [] } : {}),
		};
	}
	const rows = (await database.rows(sql`SELECT * FROM ${scope} ${NEWEST_FIRST}`)).map((row) => titleRow.parse(row));
	const spans = await matchChannelTitles(
		query.pattern,
		rows.map((row) => row.title),
		signal,
	);
	const marked = rows.map((row, index) => ({ ...row, match: spans[index] ?? null }));
	const matches = marked.filter((row) => row.match);
	const doomed = matches.filter((row) => row.status === "archived");
	const lower = needle.toLowerCase();
	const found = marked.filter(
		(row) =>
			(!query.only_matching || row.match) &&
			(!lower ||
				row.title.toLowerCase().includes(lower) ||
				(channelId === undefined && (row.channel_name ?? "").toLowerCase().includes(lower))),
	);
	const page = lastPage(found.length);
	return {
		rows: found.slice((page - 1) * TITLE_PAGE_SIZE, page * TITLE_PAGE_SIZE),
		page,
		page_size: TITLE_PAGE_SIZE,
		found: found.length,
		total: marked.length,
		matches: matches.length,
		archived_matches: doomed.length,
		channels: new Set(marked.map((row) => row.channel_id)).size,
		matching_channels: new Set(matches.map((row) => row.channel_id)).size,
		...(query.targets
			? {
					targets: doomed
						.slice(0, MAX_RESULTS)
						.map(({ id, title, published, channel_name }) => ({ id, title, published, channel_name })),
				}
			: {}),
	};
}

export const titleFilterConfirmation = z.object({
	pattern: z.string().min(1),
	videos: z
		.array(z.object({ id: z.string().regex(/^[-a-zA-Z0-9_]{1,32}$/), title: z.string() }))
		.min(1)
		.max(1000)
		.refine((videos) => new Set(videos.map((video) => video.id)).size === videos.length),
});

export type TitleFilterResult =
	| { ok: true; deleted: number; skipped: string[] }
	| { ok: false; status: 400 | 404; error: string; video_ids?: string[] }
	| { ok: false; status: 500; error: string; deleted: number; stopped_at: string };

/**
 * Applies a stored title filter to videos already archived: a channel's own, or without a channel ID the global
 * one across every channel. Each named video is ignored with the filter's reason and deleted with its files.
 * The caller names the videos it showed the administrator; nothing is deleted unless every one of them is in
 * the filter's scope and matches the filter as stored now. The filter and the title are read again right
 * before each deletion, so a filter saved or a title refreshed meanwhile spares the video: it is reported as
 * skipped.
 */
export async function applyTitleFilter(
	database: Database,
	mediaDir: string,
	channelId: string | undefined,
	{ pattern, videos }: z.infer<typeof titleFilterConfirmation>,
	now?: () => number,
): Promise<TitleFilterResult> {
	const scope = channelId ?? "all channels";
	let stored: unknown;
	if (channelId === undefined) stored = await globalTitleFilter(database);
	else {
		const [owner] = await database.rows(sql`SELECT overrides FROM channel WHERE id = ${channelId}`);
		if (!owner) return { ok: false, status: 404, error: "channel not found" };
		stored = ((owner.overrides ?? {}) as Record<string, unknown>).auto_ignore_filter;
	}
	if (typeof stored !== "string" || !stored) {
		const error = channelId === undefined ? "there is no global title filter" : "channel has no title filter";
		return { ok: false, status: 400, error };
	}
	const videoIds = videos.map((video) => video.id);
	if (stored !== pattern) return { ok: true, deleted: 0, skipped: videoIds };
	const candidates = await database.rows(sql`
		SELECT id, title, media_url, metadata->'subtitles' AS subtitles FROM video
		WHERE ${channelId === undefined ? sql`TRUE` : sql`channel_id = ${channelId}`}
		AND id IN (${sql.join(
			videoIds.map((id) => sql`${id}`),
			sql`, `,
		)})
	`);
	const byId = new Map(candidates.map((row) => [String(row.id), row]));
	let refused: string[];
	try {
		const matches = await matchChannelTitles(
			pattern,
			videos.map((video) => video.title),
		);
		refused = videoIds.filter((id, index) => !byId.has(id) || !matches[index]);
	} catch (error) {
		if (!(error instanceof SyntaxError)) throw error;
		return { ok: false, status: 400, error: `invalid title filter: ${error.message}` };
	}
	if (refused.length) {
		return {
			ok: false,
			status: 400,
			error:
				channelId === undefined
					? "videos are not archived or do not match the global title filter"
					: "videos are not of this channel or do not match its title filter",
			video_ids: refused,
		};
	}
	const skipped: string[] = [];
	let deleted = 0;
	for (const { id: videoId, title } of videos) {
		const row = byId.get(videoId);
		if (!row || row.title !== title) {
			skipped.push(videoId);
			continue;
		}
		try {
			const files = [String(row.media_url), ...(await companions(mediaDir, String(row.media_url)))];
			if (Array.isArray(row.subtitles)) for (const subtitle of row.subtitles) files.push(String(subtitle.media_url));
			const removed = await withTitleFilterFiles(database, mediaDir, videoId, files, async (tx, stage) => {
				// Keep the checked inputs stable through both the file operations and the database deletion.
				const [claimed] = await tx.rows(
					channelId === undefined
						? sql`
				SELECT v.id FROM video v JOIN app_settings s ON s.id = 1
				WHERE v.id = ${videoId} AND v.title = ${title} AND s.${GLOBAL_TITLE_FILTER} = ${pattern}
				FOR SHARE OF s FOR UPDATE OF v
			`
						: sql`
				SELECT v.id FROM video v JOIN channel c ON c.id = v.channel_id
				WHERE v.id = ${videoId} AND v.channel_id = ${channelId} AND v.title = ${title}
					AND c.overrides ->> 'auto_ignore_filter' = ${pattern}
				FOR SHARE OF c FOR UPDATE OF v
			`,
				);
				if (!claimed) return false;
				const reason = channelId === undefined ? IGNORE_GLOBAL_TITLE_FILTER : IGNORE_TITLE_FILTER;
				await deleteAndIgnore(joined(tx, database), mediaDir, [videoId], now, reason, stage);
				return true;
			});
			if (removed) deleted++;
			else skipped.push(videoId);
		} catch (error) {
			const code = error instanceof Error && "code" in error && typeof error.code === "string" ? error.code : undefined;
			const detail =
				error instanceof TitleFilterFileError
					? error.message
					: code
						? `Operation failed (${code}).`
						: "The operation failed.";
			console.error(`${scope}: title filter stopped at ${videoId}, confirmed deletions: ${deleted}. ${detail}`);
			return {
				ok: false,
				status: 500,
				deleted,
				stopped_at: videoId,
				error: `Apply stopped at ${videoId}. ${detail} The deletion of this video is unconfirmed.`,
			};
		}
	}
	console.info(`${scope}: title filter applied, videos deleted: ${deleted}, skipped: ${skipped.length}`);
	return { ok: true, deleted, skipped };
}
