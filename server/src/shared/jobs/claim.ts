import { type SQL, sql } from "drizzle-orm";
import { type Clock, fromDrizzle, type PgBoss, systemClock } from "pg-boss";
import { z } from "zod";
import type { Database, Executor } from "../db/client.ts";
import type { TaskName } from "./catalog.ts";

// A claim is one delivery of a pg-boss job to one worker. pg-boss counts every claim in retry_count, so the job's
// (id, retry_count) while it is active names this claim and no other: a later claim of the same job has a higher
// retry_count, and a resumed run gets a new job ID (recovery.ts). Every write a run makes (start, progress,
// checkpoint, outcome) locks its claim's job row first and does nothing once the claim is gone, so a worker that
// was paused, declared lost and taken over cannot touch the run of the worker that took it over. The job row is
// locked before the task_run row everywhere (here, in recovery and in the start), which keeps the lock order fixed.

export type Claim = Readonly<{ name: TaskName; id: string; retryCount: number }>;

/** One transaction of the job runner. */
export type Transact = <T>(work: (tx: Executor) => Promise<T>) => Promise<T>;

/**
 * Transactions that read pg-boss's clock: with a test clock, job_now() serves the clock's time only to sessions
 * that opt in (pg-boss opts in its own pool); production uses the system clock and PostgreSQL's time.
 */
export function transactor(database: Database, clock: Clock = systemClock): Transact {
	const testClock = clock !== systemClock;
	return (work) =>
		database.transaction(async (tx) => {
			if (testClock) await tx.rows(sql`SELECT set_config('pgboss.test_clock', 'on', true)`);
			return work(tx);
		});
}

/** pg-boss statements on the caller's connection or transaction. */
export function bossDb(executor: Executor) {
	// fromDrizzle builds each statement with drizzle's sql tag; Executor.rows normalizes the driver's result.
	return fromDrizzle({ execute: async (query) => ({ rows: await executor.rows(query as SQL) }) }, sql);
}

/** Claims the next ready job of a queue inside the caller's transaction, so the claim commits with its start. */
export async function claimNext(tx: Executor, boss: PgBoss, name: TaskName): Promise<Claim | undefined> {
	// pg-boss treats a concurrent claim of a singleton queue's active slot (unique violation) as an empty fetch,
	// which leaves the transaction aborted; the savepoint keeps it usable.
	await tx.rows(sql`SAVEPOINT claim_next`);
	const [job] = await boss.fetch(name, { batchSize: 1, db: bossDb(tx) });
	if (job === undefined) {
		await tx.rows(sql`ROLLBACK TO SAVEPOINT claim_next`);
		return undefined;
	}
	await tx.rows(sql`RELEASE SAVEPOINT claim_next`);
	return { name, id: job.id, retryCount: job.retryCount };
}

/** Locks the claim's job row; false once the claim ended or another worker holds the job. */
export async function holdsClaim(tx: Executor, { name, id, retryCount }: Claim): Promise<boolean> {
	const rows = await tx.rows(sql`
		SELECT 1 FROM pgboss.job
		WHERE name = ${name} AND id = ${id}::uuid AND retry_count = ${retryCount} AND state = 'active'
		FOR UPDATE
	`);
	return rows.length > 0;
}

/**
 * Ends the claim's job in pg-boss in the caller's transaction, together with the run's outcome. Written directly:
 * pg-boss's fail() would retry a job with retries left, and the runner, not pg-boss, decides about new attempts.
 */
export async function endClaim(
	tx: Executor,
	{ name, id, retryCount }: Claim,
	state: "completed" | "failed",
	message?: string,
): Promise<void> {
	await tx.rows(sql`
		UPDATE pgboss.job SET state = ${state}::pgboss.job_state, completed_on = pgboss.job_now(),
			output = ${JSON.stringify(message === undefined ? {} : { message })}::jsonb
		WHERE name = ${name} AND id = ${id}::uuid AND retry_count = ${retryCount} AND state = 'active'
	`);
}

const sent = z.object({ id: z.string() });

/**
 * Queues the next delivery of a run as a new job, so it gets a claim identity of its own. Its data is the ended
 * job's, copied inside PostgreSQL (no JSON number passes through JavaScript), with the run's attempt count.
 */
export async function sendNext(
	tx: Executor,
	boss: PgBoss,
	{ name, id }: Claim,
	{ attempt, startAfterSeconds }: { attempt: number; startAfterSeconds: number },
): Promise<string> {
	const next = await boss.send(name, {}, { db: bossDb(tx), startAfter: startAfterSeconds });
	if (next === null) throw new Error(`pg-boss did not accept the next delivery of job ${id}`);
	const [row] = await tx.rows(sql`
		UPDATE pgboss.job n SET data = o.data || jsonb_build_object('attempt', ${attempt}::int)
		FROM pgboss.job o WHERE n.name = ${name} AND n.id = ${next}::uuid AND o.name = ${name} AND o.id = ${id}::uuid
		RETURNING n.id::text AS id
	`);
	return sent.parse(row).id;
}
