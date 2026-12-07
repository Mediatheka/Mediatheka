import { sql } from "drizzle-orm";
import type { PgBoss } from "pg-boss";
import { z } from "zod";
import { DOWNLOAD_TASK, type TaskName } from "./catalog.ts";
import { endClaim, sendNext, type Transact } from "./claim.ts";
import { envelope } from "./queue.ts";
import { TERMINAL } from "./run.ts";

// Worker loss, ported from backend/task/jobs.py recover_stalled_jobs.
// A worker refreshes heartbeat_on of every claim it holds (worker.ts); a claim counts as stalled once
// its heartbeat is older than 120 seconds, because the heartbeat shares the worker's event loop, which lags for tens
// of seconds under download load. The worker running the pass passes the jobs it holds itself, which are never
// stalled. A stalled download resumes without using up one of its three attempts, until its sixth interruption;
// every other stalled run fails and needs an explicit new start.
//
// Recovery ends the stalled claim and, where the run goes on, queues a new job for it (claim.ts), so the lost worker
// can no longer write to the run if it comes back. A run whose outcome was already written (a stop noticed at a
// checkpoint) keeps it, and a claim whose run never started goes back to the queue without counting an interruption.

export const STALE_WORKER_SECONDS = 120;
export const MAX_DOWNLOAD_INTERRUPTIONS = 5;
// RuntimeQueue.CLAIM_SECONDS: the lost worker's claims on queued downloads may outlive its heartbeat.
export const RESUME_DELAY_SECONDS = 300;

/**
 * resumed: the run goes on in a new job; requeued: the run had not started and goes back to the queue;
 * settled: the run had already ended and keeps its outcome; failed: the run ends in FAILURE.
 */
export type Recovered = {
	id: string;
	name: string;
	taskId: string | null;
	resumed: boolean;
	interruptions: number;
	action: "resumed" | "requeued" | "settled" | "failed";
};

const stalled = z.object({ id: z.string(), name: z.string(), retry_count: z.coerce.number(), data: z.unknown() });
const run = z.object({ status: z.string(), interruptions: z.coerce.number() });

/** One recovery pass; returns what it did with each stalled claim. */
export async function recoverStalledJobs(
	transact: Transact,
	boss: PgBoss,
	{ queues, ownJobIds }: { queues: readonly TaskName[]; ownJobIds: readonly string[] },
): Promise<Recovered[]> {
	return transact(async (tx) => {
		const jobs = z.array(stalled).parse(
			await tx.rows(sql`
				SELECT j.id::text AS id, j.name, j.retry_count, j.data
				FROM pgboss.job j
				WHERE j.state = 'active'
					AND j.name IN (SELECT jsonb_array_elements_text(${JSON.stringify(queues)}::jsonb))
					AND COALESCE(j.heartbeat_on, j.started_on) < pgboss.job_now() - make_interval(secs => ${STALE_WORKER_SECONDS})
					AND j.id::text NOT IN (SELECT jsonb_array_elements_text(${JSON.stringify(ownJobIds)}::jsonb))
				ORDER BY j.name, j.id
				FOR UPDATE OF j SKIP LOCKED
			`),
		);
		const recovered: Recovered[] = [];
		for (const job of jobs) {
			const name = job.name as TaskName;
			const claim = { name, id: job.id, retryCount: job.retry_count };
			const parsed = envelope.safeParse(job.data);
			const taskId = parsed.success ? parsed.data.task_id : null;
			const attempt = parsed.success ? parsed.data.attempt : 0;
			const [found] =
				taskId === null
					? []
					: await tx.rows(sql`SELECT status, interruptions FROM task_run WHERE task_id = ${taskId} FOR UPDATE`);
			const state = found === undefined ? undefined : run.parse(found);
			const report = (action: Recovered["action"], interruptions = state?.interruptions ?? 0) =>
				recovered.push({
					id: job.id,
					name,
					taskId,
					resumed: action === "resumed" || action === "requeued",
					interruptions,
					action,
				});

			if (taskId === null || state === undefined) {
				await endClaim(tx, claim, "failed", "worker interrupted");
				report("failed");
			} else if (TERMINAL.has(state.status)) {
				await endClaim(tx, claim, "completed", "outcome written before the worker was lost");
				report("settled");
			} else if (state.status !== "STARTED") {
				// Claimed by a worker that was lost before the run's start committed (PENDING, or RETRY of a resumed run).
				await endClaim(tx, claim, "failed", "worker lost before the run started");
				await sendNext(tx, boss, claim, { attempt, startAfterSeconds: 0 });
				report("requeued");
			} else if (name === DOWNLOAD_TASK && state.interruptions + 1 <= MAX_DOWNLOAD_INTERRUPTIONS) {
				const interruptions = state.interruptions + 1;
				await tx.rows(sql`
					UPDATE task_run SET status = 'RETRY', interruptions = ${interruptions} WHERE task_id = ${taskId}
				`);
				await endClaim(tx, claim, "failed", "worker interrupted");
				await sendNext(tx, boss, claim, { attempt, startAfterSeconds: RESUME_DELAY_SECONDS });
				report("resumed", interruptions);
			} else {
				const interruptions = state.interruptions + (name === DOWNLOAD_TASK ? 1 : 0);
				const result =
					name === DOWNLOAD_TASK
						? `Worker interrupted ${interruptions} times; explicit retry required`
						: "Worker interrupted; explicit retry required";
				await tx.rows(sql`
					UPDATE task_run SET status = 'FAILURE', interruptions = ${interruptions}, result = ${result},
						traceback = NULL, date_done = now()
					WHERE task_id = ${taskId}
				`);
				await endClaim(tx, claim, "failed", "worker interrupted");
				report("failed", interruptions);
			}
		}
		return recovered;
	});
}
