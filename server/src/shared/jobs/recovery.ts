import type { Db } from "pg-boss";
import { z } from "zod";
import { BOSS_SCHEMA } from "./boss.ts";
import { DOWNLOAD_TASK, type TaskName } from "./catalog.ts";

// Worker loss, ported from backend/task/jobs.py recover_stalled_jobs.
// A worker refreshes heartbeat_on of every job it holds (worker.ts); a job counts as stalled once its
// heartbeat is older than 120 seconds, because the heartbeat shares the worker's event loop, which lags for tens of
// seconds under download load. The worker running the pass passes the jobs it holds itself, which are never stalled.
// A stalled download resumes without using up one of its three attempts, until its sixth interruption; every other
// stalled job fails and needs an explicit new start.
//
// This writes pg-boss's job table directly: pg-boss can neither return an active job to the queue without counting
// an attempt nor fail a job with retries left terminally. pg-boss is pinned exactly; the PostgreSQL tests exercise
// these statements against its schema.

export const STALE_WORKER_SECONDS = 120;
export const MAX_DOWNLOAD_INTERRUPTIONS = 5;
// RuntimeQueue.CLAIM_SECONDS: the lost worker's claims on queued downloads may outlive its heartbeat.
export const RESUME_DELAY_SECONDS = 300;

const recovered = z.object({
	id: z.string(),
	name: z.string(),
	taskId: z.string().nullable(),
	resumed: z.boolean(),
	interruptions: z.coerce.number(),
});
export type Recovered = z.infer<typeof recovered>;

const statement = `
	WITH stalled AS (
		SELECT j.id, j.name, j.data->>'task_id' AS task_id
		FROM ${BOSS_SCHEMA}.job j
		WHERE j.state = 'active' AND j.name = ANY($1::text[])
			AND COALESCE(j.heartbeat_on, j.started_on) < ${BOSS_SCHEMA}.job_now() - make_interval(secs => $2)
			AND NOT (j.id = ANY($3::uuid[]))
		FOR UPDATE OF j SKIP LOCKED
	),
	decided AS (
		SELECT s.id, s.name, s.task_id,
			COALESCE(t.interruptions, 0) + CASE WHEN s.name = $4 THEN 1 ELSE 0 END AS interruptions,
			(s.name = $4 AND COALESCE(t.interruptions, 0) + 1 <= $5) AS resumed
		FROM stalled s LEFT JOIN public.task_run t ON t.task_id = s.task_id
	),
	resumed AS (
		UPDATE ${BOSS_SCHEMA}.job j SET state = 'retry', started_on = NULL, heartbeat_on = NULL,
			start_after = ${BOSS_SCHEMA}.job_now() + make_interval(secs => $6),
			keep_until = ${BOSS_SCHEMA}.job_now() + make_interval(secs => $6) + (j.keep_until - j.start_after)
		FROM decided d WHERE j.id = d.id AND j.name = d.name AND d.resumed
		RETURNING j.id
	),
	failed AS (
		UPDATE ${BOSS_SCHEMA}.job j SET state = 'failed', completed_on = ${BOSS_SCHEMA}.job_now(),
			output = jsonb_build_object('message', 'worker interrupted')
		FROM decided d WHERE j.id = d.id AND j.name = d.name AND NOT d.resumed
		RETURNING j.id
	),
	runs AS (
		UPDATE public.task_run t SET
			interruptions = d.interruptions,
			status = CASE WHEN d.resumed THEN 'RETRY' ELSE 'FAILURE' END,
			result = CASE
				WHEN d.resumed THEN t.result
				WHEN d.name = $4 THEN format('Worker interrupted %s times; explicit retry required', d.interruptions)
				ELSE 'Worker interrupted; explicit retry required'
			END,
			traceback = CASE WHEN d.resumed THEN t.traceback END,
			date_done = CASE WHEN d.resumed THEN t.date_done ELSE now() END
		FROM decided d WHERE t.task_id = d.task_id
		RETURNING t.task_id
	)
	SELECT d.id::text AS id, d.name, d.task_id AS "taskId", d.resumed, d.interruptions
	FROM decided d ORDER BY d.name, d.id
`;

/** One recovery pass; returns what it resumed or failed. */
export async function recoverStalledJobs(
	db: Db,
	{ queues, ownJobIds }: { queues: readonly TaskName[]; ownJobIds: readonly string[] },
): Promise<Recovered[]> {
	const { rows } = await db.executeSql(statement, [
		[...queues],
		STALE_WORKER_SECONDS,
		[...ownJobIds],
		DOWNLOAD_TASK,
		MAX_DOWNLOAD_INTERRUPTIONS,
		RESUME_DELAY_SECONDS,
	]);
	return z.array(recovered).parse(rows);
}
