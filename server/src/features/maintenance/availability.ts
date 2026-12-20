import { type SQL, sql } from "drizzle-orm";
import { z } from "zod";
import type { Database } from "../../shared/db/client.ts";
import type { JobContext } from "../../shared/jobs/index.ts";
import { videoUrl, ytdlpDescribedSources } from "../../shared/sources/index.ts";
import type { YtDlp } from "../../shared/ytdlp/index.ts";
import { getSettings } from "../settings/index.ts";
import { randSleep } from "../subscriptions/scan.ts";
import { isConfirmedUnavailable } from "./gone.ts";

// django:appsettings/src/reindex.py VideoAvailability: a bounded, paced batch of active and of inactive videos is
// looked up on YouTube. Only an explicit reason deactivates an active video, only its own metadata reactivates an
// inactive one; every lookup records availability_checked_at and nothing else of the archived video changes.

export const ACTIVE_MAX_BATCH_SIZE = 9999;
export const INACTIVE_BATCH_SIZE = 10;
// At 50 per daily run, the 314 remaining checks fit in seven runs with room for a small backlog increase.
const INACTIVE_BACKLOG_BATCH_SIZE = 50;
const INACTIVE_BACKLOG_SINCE = "2026-11-30T00:00:00+01:00";
const RECHECK_DAYS = 90;

export type AvailabilityDeps = Readonly<{
	database: Database;
	ytdlp: Pick<YtDlp, "extractInfo">;
	/** youtube_cookie_is_valid: true unless cookie import is on and the session check fails. */
	cookieValid: () => Promise<boolean>;
	now?: () => Date;
	sleep?: (ms: number) => Promise<void>;
	random?: () => number;
	/** Batch sizes, smaller in tests as Django's tests patch them. */
	activeMaxBatchSize?: number;
	inactiveBatchSize?: number;
}>;

/** active_batch_size: the former refresh sweep's daily share with 20% headroom. */
export function activeBatchSize(population: number, max = ACTIVE_MAX_BATCH_SIZE): number {
	const dailyShare = Math.floor(((Math.floor(population / RECHECK_DAYS) + 1) * 6) / 5);
	return Math.min(population, dailyShare, max);
}

// The timestamp travels as PostgreSQL's text so the compare-and-set below matches it to the microsecond.
const dueRow = z.object({ id: z.string(), checked_at: z.string().nullable() });

/** VideoAvailability.check: returns how many videos were looked up. */
export async function checkAvailability(deps: AvailabilityDeps, task?: JobContext): Promise<number> {
	if (!(await deps.cookieValid())) {
		console.log("[availability] cookie invalid, exiting...");
		return 0;
	}
	const now = deps.now ?? (() => new Date());
	const cutoff = new Date(now().getTime() - RECHECK_DAYS * 24 * 60 * 60 * 1000).toISOString();
	// yt-dlp's answer about a video of a source with a catalog names it by another ID and proves nothing: such
	// videos are neither checked nor counted, so they never take a place in a batch nor lose theirs.
	const described = ytdlpDescribedSources();
	const ofChecked = described.length
		? sql`source IN (${sql.join(
				described.map((name) => sql`${name}`),
				sql`, `,
			)})`
		: sql`FALSE`;
	const [counted] = await deps.database.rows(sql`SELECT count(*)::int AS n FROM video WHERE active AND ${ofChecked}`);
	const dueVideos = async (active: boolean, due: SQL, limit: number) => {
		const rows = await deps.database.rows(sql`
			SELECT id, availability_checked_at::text AS checked_at FROM video
			WHERE active = ${active} AND ${ofChecked} AND (availability_checked_at IS NULL OR ${due})
			ORDER BY availability_checked_at ASC NULLS FIRST, id LIMIT ${limit}
		`);
		return z.array(dueRow).parse(rows);
	};
	// Both cohorts are read before a lookup can move a row between them.
	const due = sql`availability_checked_at <= ${cutoff}::timestamptz`;
	const active = await dueVideos(true, due, activeBatchSize(Number(counted?.n ?? 0), deps.activeMaxBatchSize));
	const backlog = await dueVideos(
		false,
		sql`availability_checked_at < ${INACTIVE_BACKLOG_SINCE}::timestamptz`,
		deps.inactiveBatchSize ?? INACTIVE_BACKLOG_BATCH_SIZE,
	);
	const inactive = backlog.length
		? backlog
		: await dueVideos(false, due, deps.inactiveBatchSize ?? INACTIVE_BATCH_SIZE);
	const batches = [
		[true, active],
		[false, inactive],
	] as const;
	const interval = (await getSettings(deps.database)).downloads.sleep_interval || 0;
	// rand_sleep starts at half the interval, so two seconds keep at least one second between lookups.
	const pacing = { downloads: { sleep_interval: Math.max(2, interval) } };
	let checked = 0;
	for (const [active, batch] of batches) {
		for (const { id, checked_at } of batch) {
			if (task && (await task.checkpoint())) return checked;
			await checkVideo(deps, now, id, active, checked_at);
			checked += 1;
			await randSleep(deps, pacing);
		}
	}
	return checked;
}

/** _check_video: one lookup; the row only changes when nobody else checked or toggled it meanwhile. */
async function checkVideo(
	deps: AvailabilityDeps,
	now: () => Date,
	videoId: string,
	active: boolean,
	lastCheck: string | null,
): Promise<void> {
	const info = await deps.ytdlp.extractInfo(videoUrl(videoId));
	let nextActive = active;
	if (active && !info.ok && isConfirmedUnavailable(videoId, info.failure.message)) nextActive = false;
	else if (!active && info.ok && info.value.id === videoId && (info.value._type ?? "video") === "video")
		nextActive = true;
	await deps.database.rows(sql`
		UPDATE video SET availability_checked_at = ${now().toISOString()}::timestamptz, active = ${nextActive}
		WHERE id = ${videoId} AND active = ${active}
			AND availability_checked_at IS NOT DISTINCT FROM ${lastCheck}::timestamptz
	`);
}
