import { type SQL, sql } from "drizzle-orm";
import { z } from "zod";
import type { Executor } from "../../shared/db/client.ts";
import { downloadingSources, FINAL_REFUSALS } from "../../shared/sources/index.ts";

// Download runs own their videos. A run takes on the pending videos it will work on when it starts and keeps
// them in task_run_video until it ends; it works on nothing else, so a video added meanwhile waits for the next run.
// A waiting run owns nothing yet: the videos it will take follow from the queue, in run order, the same rule it
// applies when it starts. What no waiting run will take belongs to the next scheduled run.

/** A catch-up run retries a failure once a day, below 24 h so a failure some minutes into one run is due again. */
export const RETRY_GAP_SECONDS = 20 * 60 * 60;
export const RETRY_PERIOD_SECONDS = 7 * 24 * 60 * 60;

const UNFINISHED = sql`('PENDING', 'RETRY', 'STARTED')`;

/** What a download run works on: only automatic-start videos, or only what a failed run left (its retry). */
export type RunMode = { autoOnly: boolean; retryOf?: string | null };

/**
 * A failure a full run retries now: never retried daily yet, or due within the retry period. A source's final
 * refusal (an expired or geo-blocked video) waits for a retry by hand.
 */
export function dueRetry(now: number): SQL {
	const final = sql.join(
		FINAL_REFUSALS.map((reason) => sql`${reason}`),
		sql`, `,
	);
	return sql`metadata ? 'message' AND coalesce(metadata ->> 'failure_reason', '') NOT IN (${final})
		AND (NOT (metadata ? 'first_failed_at') OR (
		metadata -> 'first_failed_at' > ${String(now - RETRY_PERIOD_SECONDS)}::jsonb
		AND metadata -> 'last_failed_at' <= ${String(now - RETRY_GAP_SECONDS)}::jsonb))`;
}

/** Rows of the sources the downloader can fetch; the queue rows of other sources wait without any run taking them. */
export function downloadable(): SQL {
	const names = downloadingSources();
	if (names.length === 0) return sql`FALSE`;
	return sql`download.source IN (${sql.join(
		names.map((name) => sql`${name}`),
		sql`, `,
	)})`;
}

/** The pending rows of the download table a run of this mode takes on, before ownership; never NULL. */
function takes(mode: RunMode, now: number): SQL {
	return sql`coalesce(${rule(mode, now)} AND ${downloadable()}, false)`;
}

function rule({ autoOnly, retryOf }: RunMode, now: number): SQL {
	if (retryOf) {
		return sql`(status = 'pending' AND id IN (SELECT video_id FROM task_run_video WHERE task_id = ${retryOf}))`;
	}
	if (autoOnly) {
		return sql`(status = 'pending' AND metadata -> 'auto_start' = 'true'::jsonb AND NOT (metadata ? 'message'))`;
	}
	return sql`(status = 'pending' AND (NOT (metadata ? 'message') OR (${dueRetry(now)})))`;
}

/**
 * Rows of the download table no unfinished run still has to work on. A video a run already worked on (a failure it
 * keeps pending) is free again: a later run takes it once its retry is due, even while the earlier run is unfinished.
 */
const UNOWNED = sql`NOT EXISTS (
	SELECT 1 FROM task_run_video o JOIN task_run r ON r.task_id = o.task_id
	WHERE o.video_id = download.id AND o.finished_at IS NULL AND r.status IN ${UNFINISHED}
)`;

/** The rows a run owns and has not worked on yet. */
export function ownedBy(taskId: string): SQL {
	return sql`id IN (SELECT video_id FROM task_run_video WHERE task_id = ${taskId} AND finished_at IS NULL)`;
}

/** Bulk changes must take download locks in the same order as run claims and window saves. */
export function lockedDownloadIds(where: SQL): SQL {
	return sql`SELECT id FROM download WHERE ${where} ORDER BY timestamp, id FOR UPDATE`;
}

/**
 * A starting run takes on its videos, once: a run resumed after a lost worker or a retry keeps what it took. A retry
 * (RetryJob) tries again what failed in this run; a run retried by hand (retryOf) starts its videos over.
 */
export async function claimRunVideos(
	executor: Executor,
	taskId: string,
	mode: RunMode,
	{ now, resumed }: { now: number; resumed: boolean },
): Promise<void> {
	const [row] = await executor.rows(
		sql`SELECT EXISTS (SELECT 1 FROM task_run_video WHERE task_id = ${taskId}) AS owned`,
	);
	if (row?.owned === true) {
		if (!resumed) return;
		await executor.rows(sql`
			UPDATE task_run_video SET finished_at = NULL
			WHERE task_id = ${taskId} AND video_id IN (
				SELECT id FROM download WHERE status = 'pending' AND metadata ->> 'retry_task_id' = ${taskId}
			)
		`);
		return;
	}
	// Take the same row order as retention so a concurrent save cannot leave a new membership behind.
	const claimed = await executor.rows(sql`
		INSERT INTO task_run_video (task_id, video_id)
		SELECT ${taskId}, id FROM download WHERE ${takes(mode, now)} AND ${UNOWNED}
		ORDER BY timestamp, id FOR KEY SHARE
		ON CONFLICT DO NOTHING RETURNING video_id
	`);
	if (mode.retryOf && claimed.length > 0) {
		await executor.rows(sql`
			UPDATE download SET metadata = metadata - 'message' - 'retry_task_id' - 'first_failed_at' - 'last_failed_at'
				- 'failure_reason'
			WHERE id IN (${lockedDownloadIds(ownedBy(taskId))})
		`);
	}
}

/** The run worked on the video: downloaded, ignored by a filter, or failed. */
export async function finishRunVideo(executor: Executor, taskId: string, videoId: string): Promise<void> {
	await executor.rows(sql`
		UPDATE task_run_video SET finished_at = now() WHERE task_id = ${taskId} AND video_id = ${videoId}
	`);
}

/** Download now on a video a running run already worked on moves it into the next run. */
export async function releaseFinished(executor: Executor, videoId: string): Promise<void> {
	await executor.rows(sql`
		DELETE FROM task_run_video o USING task_run r
		WHERE o.video_id = ${videoId} AND o.finished_at IS NOT NULL AND r.task_id = o.task_id
			AND r.status IN ${UNFINISHED}
	`);
}

const runRow = z.object({
	task_id: z.string(),
	status: z.string(),
	command: z.string().nullable(),
	auto_only: z.boolean().nullable(),
	retry_of: z.string().nullable(),
});

/** The pending rows each unfinished download run works on, and those left for the next scheduled run. */
export type RunScopes = { runs: Map<string, { status: string; scope: SQL }>; scheduled: SQL };

/** The scope of every unfinished download run, in run order (task_run.data holds the run's job data). */
export async function runScopes(executor: Executor, now: number): Promise<RunScopes> {
	const rows = z.array(runRow).parse(
		await executor.rows(sql`
			SELECT task_id, status, command, (data ->> 'auto_only')::boolean AS auto_only, data ->> 'retry_of' AS retry_of
			FROM task_run WHERE name = 'download_pending' AND status IN ${UNFINISHED} ORDER BY id
		`),
	);
	const runs: RunScopes["runs"] = new Map();
	const taken: SQL[] = [];
	for (const row of rows) {
		if (row.status !== "PENDING") {
			runs.set(row.task_id, { status: row.status, scope: sql`(status = 'pending' AND ${ownedBy(row.task_id)})` });
			continue;
		}
		// A run stopped before it started ends without taking anything.
		if (row.command === "STOP") {
			runs.set(row.task_id, { status: row.status, scope: sql`FALSE` });
			continue;
		}
		const own = takes({ autoOnly: row.auto_only ?? false, retryOf: row.retry_of }, now);
		const earlier = taken.length > 0 ? sql` AND NOT (${sql.join(taken, sql` OR `)})` : sql``;
		runs.set(row.task_id, { status: row.status, scope: sql`(${own} AND ${UNOWNED}${earlier})` });
		taken.push(own);
	}
	const earlier = taken.length > 0 ? sql` AND NOT (${sql.join(taken, sql` OR `)})` : sql``;
	return { runs, scheduled: sql`(status = 'pending' AND ${downloadable()} AND ${UNOWNED}${earlier})` };
}

/** The ID of the next scheduled download run in the API. */
export const SCHEDULED_RUN = "scheduled";

/** The pending rows of one download run, or of the next scheduled one; nothing for any other ID. */
export async function runScope(executor: Executor, taskId: string, now: number): Promise<SQL> {
	const scopes = await runScopes(executor, now);
	if (taskId === SCHEDULED_RUN) return scopes.scheduled;
	return scopes.runs.get(taskId)?.scope ?? sql`FALSE`;
}

export type RunVideoCount = { total: number; done: number };

const countRow = z.object({ n: z.coerce.number(), done: z.coerce.number() });

/** How many videos each unfinished download run has, and how many it worked on; the same for the next scheduled run. */
export async function runVideoCounts(
	executor: Executor,
	now: number,
): Promise<{ runs: Map<string, RunVideoCount>; scheduled: number }> {
	const scopes = await runScopes(executor, now);
	const count = async (scope: SQL) =>
		countRow.parse((await executor.rows(sql`SELECT count(*)::int AS n, 0 AS done FROM download WHERE ${scope}`))[0]).n;
	const runs = new Map<string, RunVideoCount>();
	for (const [taskId, { status, scope }] of scopes.runs) {
		const toCome = await count(scope);
		if (status === "PENDING") {
			runs.set(taskId, { total: toCome, done: 0 });
			continue;
		}
		const [row] = await executor.rows(sql`
			SELECT 0 AS n, count(*)::int AS done FROM task_run_video WHERE task_id = ${taskId} AND finished_at IS NOT NULL
		`);
		const done = countRow.parse(row).done;
		runs.set(taskId, { total: toCome + done, done });
	}
	return { runs, scheduled: await count(scopes.scheduled) };
}

/** One video a run worked on; outcome as it stands now, so a failure cleared by hand reads as waiting. */
export type FinishedVideo = {
	youtube_id: string;
	title: string;
	channel_id: string;
	outcome: "downloaded" | "ignored" | "failed" | "waiting" | "removed";
	message: string | null;
	finished_at: string;
};

const finishedRow = z.object({
	youtube_id: z.string(),
	title: z.string(),
	channel_id: z.string(),
	outcome: z.enum(["downloaded", "ignored", "failed", "waiting", "removed"]),
	message: z.string().nullable(),
	finished_at: z.string(),
});

/** The videos a run worked on, in the order it finished them, for GET /api/task/runs/<task_id>/videos/. */
export async function finishedVideos(executor: Executor, taskId: string): Promise<FinishedVideo[]> {
	const rows = await executor.rows(sql`
		SELECT o.video_id AS youtube_id, coalesce(v.title, d.title, '') AS title,
			coalesce(v.channel_id, d.channel_id, '') AS channel_id,
			CASE WHEN d.id IS NULL THEN CASE WHEN v.id IS NULL THEN 'removed' ELSE 'downloaded' END
				WHEN d.status = 'ignore' THEN 'ignored'
				WHEN d.metadata ? 'message' THEN 'failed'
				ELSE 'waiting' END AS outcome,
			d.metadata ->> 'message' AS message,
			to_char(o.finished_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS finished_at
		FROM task_run_video o
			LEFT JOIN download d ON d.id = o.video_id
			LEFT JOIN video v ON v.id = o.video_id
		WHERE o.task_id = ${taskId} AND o.finished_at IS NOT NULL
		ORDER BY o.finished_at, o.video_id
	`);
	return z.array(finishedRow).parse(rows);
}
