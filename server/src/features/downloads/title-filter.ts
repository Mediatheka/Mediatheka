import { sql } from "drizzle-orm";
import { z } from "zod";
import type { Database } from "../../shared/db/client.ts";
import { MAX_RESULTS } from "../../shared/lib/pagination.ts";
import { matchChannelTitles } from "../../shared/lib/title-match.ts";
import { deleteAndIgnore } from "./delete-and-ignore.ts";
import { joined } from "./downloader.ts";
import { IGNORE_TITLE_FILTER } from "./schema.ts";
import { TitleFilterFileError, withTitleFilterFiles } from "./title-filter-files.ts";

/** One statement sees both tables at the same instant, including the row that proves truncation. */
export async function channelFilterTitles(
	database: Database,
	channelId: string,
	pattern: string,
	signal?: AbortSignal,
) {
	const rows = await database.rows(sql`
		SELECT id, title, 'archived' AS status, to_char(published AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS published,
			NULL::text AS ignore_reason FROM video WHERE channel_id = ${channelId}
		UNION ALL
		SELECT d.id, d.title, d.status, d.metadata->>'published', d.metadata->>'ignore_reason'
			FROM download d WHERE d.channel_id = ${channelId} AND d.status IN ('pending', 'ignore')
			AND NOT EXISTS (SELECT 1 FROM video v WHERE v.id = d.id AND v.channel_id = d.channel_id)
		ORDER BY id LIMIT ${MAX_RESULTS + 1}
	`);
	const visible = rows.slice(0, MAX_RESULTS);
	const spans = pattern
		? await matchChannelTitles(
				pattern,
				visible.map((row) => String(row.title)),
				signal,
			)
		: [];
	return { rows: visible.map((row, i) => ({ ...row, match: spans[i] ?? null })), complete: rows.length <= MAX_RESULTS };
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
 * Applies a channel's stored title filter to videos already archived: each named video is ignored with reason
 * title_filter and deleted with its files. The caller names the videos it showed the administrator; nothing is
 * deleted unless every one of them belongs to the channel and matches the filter as stored now. The filter and
 * the title are read again right before each deletion, so a filter saved or a title refreshed meanwhile spares
 * the video: it is reported as skipped.
 */
export async function applyTitleFilter(
	database: Database,
	mediaDir: string,
	channelId: string,
	{ pattern, videos }: z.infer<typeof titleFilterConfirmation>,
	now?: () => number,
): Promise<TitleFilterResult> {
	const [owner] = await database.rows(sql`SELECT overrides FROM channel WHERE id = ${channelId}`);
	if (!owner) return { ok: false, status: 404, error: "channel not found" };
	const stored = ((owner.overrides ?? {}) as Record<string, unknown>).auto_ignore_filter;
	if (typeof stored !== "string" || !stored) return { ok: false, status: 400, error: "channel has no title filter" };
	const videoIds = videos.map((video) => video.id);
	if (stored !== pattern) return { ok: true, deleted: 0, skipped: videoIds };
	const candidates = await database.rows(sql`
		SELECT id, title, media_url, metadata->'subtitles' AS subtitles FROM video WHERE channel_id = ${channelId}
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
			error: "videos are not of this channel or do not match its title filter",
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
			const files = [String(row.media_url)];
			if (Array.isArray(row.subtitles)) for (const subtitle of row.subtitles) files.push(String(subtitle.media_url));
			const removed = await withTitleFilterFiles(database, mediaDir, videoId, files, async (tx, stage) => {
				// Keep the checked inputs stable through both the file operations and the database deletion.
				const [claimed] = await tx.rows(sql`
				SELECT v.id FROM video v JOIN channel c ON c.id = v.channel_id
				WHERE v.id = ${videoId} AND v.channel_id = ${channelId} AND v.title = ${title}
					AND c.overrides ->> 'auto_ignore_filter' = ${pattern}
				FOR SHARE OF c FOR UPDATE OF v
			`);
				if (!claimed) return false;
				await deleteAndIgnore(joined(tx, database), mediaDir, [videoId], now, IGNORE_TITLE_FILTER, stage);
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
			console.error(`${channelId}: title filter stopped at ${videoId}, confirmed deletions: ${deleted}. ${detail}`);
			return {
				ok: false,
				status: 500,
				deleted,
				stopped_at: videoId,
				error: `Apply stopped at ${videoId}. ${detail} The deletion of this video is unconfirmed.`,
			};
		}
	}
	console.info(`${channelId}: title filter applied, videos deleted: ${deleted}, skipped: ${skipped.length}`);
	return { ok: true, deleted, skipped };
}
