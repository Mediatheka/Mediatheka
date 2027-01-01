import { randomUUID } from "node:crypto";
import { type SQL, sql } from "drizzle-orm";
import { z } from "zod";
import type { Database, Executor } from "../db/client.ts";

// Django's RuntimeQueue (django:common/src/runtime.py): an ordered, deduplicating work list in
// runtime_queue_entry with fenced, expiring claims. Claims are remembered by the instance that took them, so
// only that instance can renew, release or acknowledge them.

export const CLAIM_SECONDS = 300;

export class QueueClaimExpired extends Error {}

const claimed = z.object({ value: z.string(), position: z.coerce.number() });

/** Runs work in a transaction of the database, or directly in the caller's transaction. */
async function atomic<T>(executor: Executor | Database, work: (tx: Executor) => Promise<T>): Promise<T> {
	return "transaction" in executor ? executor.transaction(work) : work(executor);
}

export type RuntimeQueue = ReturnType<typeof runtimeQueue>;

export function runtimeQueue(executor: Executor | Database, name: string) {
	const claims = new Map<string, string>();

	async function addList(values: readonly string[], tx: Executor | Database = executor): Promise<void> {
		if (values.length === 0) return;
		await atomic(tx, async (inner) => {
			await inner.rows(sql`
				INSERT INTO runtime_queue_state (queue, next_position) VALUES (${name}, 1) ON CONFLICT (queue) DO NOTHING
			`);
			const [state] = await inner.rows(
				sql`SELECT next_position FROM runtime_queue_state WHERE queue = ${name} FOR UPDATE`,
			);
			let next = Number(state?.next_position ?? 1);
			for (const value of values) {
				if (!value) continue;
				const inserted = await inner.rows(sql`
					INSERT INTO runtime_queue_entry (queue, value, position) VALUES (${name}, ${value}, ${next})
					ON CONFLICT (queue, value) DO NOTHING RETURNING id
				`);
				if (inserted.length > 0) next += 1;
			}
			await inner.rows(sql`UPDATE runtime_queue_state SET next_position = ${next} WHERE queue = ${name}`);
		});
	}

	const api = {
		name,

		async getAll(): Promise<string[]> {
			const rows = await executor.rows(
				sql`SELECT value FROM runtime_queue_entry WHERE queue = ${name} ORDER BY position`,
			);
			return rows.map((row) => String(row.value));
		},

		/** The highest position queued, or null for an empty queue (RuntimeQueue.max_score). */
		async maxPosition(): Promise<number | null> {
			const [row] = await executor.rows(sql`SELECT max(position) AS n FROM runtime_queue_entry WHERE queue = ${name}`);
			return row?.n === null || row?.n === undefined ? null : Number(row.n);
		},

		/** How many entries are ahead of value, or null when it is not queued (RuntimeQueue.get_rank). */
		async rank(value: string): Promise<number | null> {
			const [row] = await executor.rows(sql`
				SELECT (SELECT count(*)::int FROM runtime_queue_entry ahead WHERE ahead.queue = ${name} AND ahead.position < entry.position) AS n
				FROM runtime_queue_entry entry WHERE entry.queue = ${name} AND entry.value = ${value}
			`);
			return row === undefined ? null : Number(row.n);
		},

		async length(): Promise<number> {
			const [row] = await executor.rows(sql`SELECT count(*)::int AS n FROM runtime_queue_entry WHERE queue = ${name}`);
			return Number(row?.n ?? 0);
		},

		/** Appends values not queued yet; tx joins the caller's transaction. */
		add(value: string, tx?: Executor | Database): Promise<void> {
			return addList(value ? [value] : [], tx);
		},
		addList,

		/**
		 * Claims the first unclaimed (or expired) entry, optionally among the values an SQL subquery selects,
		 * skipping rows another worker is claiming right now. Returns its value and position, or null. first orders
		 * entries ahead of the queue's own order, an SQL expression over runtime_queue_entry (NULLs last).
		 */
		async getNext(eligible?: SQL, first?: SQL): Promise<{ value: string; position: number } | null> {
			const owner = randomUUID();
			const filter = eligible ? sql`AND value IN (${eligible})` : sql``;
			const rows = await executor.rows(sql`
				UPDATE runtime_queue_entry SET claimed_by = ${owner}, claimed_until = now() + make_interval(secs => ${CLAIM_SECONDS})
				WHERE id = (
					SELECT id FROM runtime_queue_entry
					WHERE queue = ${name} AND (claimed_until IS NULL OR claimed_until <= now()) ${filter}
					ORDER BY ${first ? sql`${first} NULLS LAST, ` : sql``}position LIMIT 1 FOR UPDATE SKIP LOCKED
				)
				RETURNING value, position
			`);
			const [row] = rows;
			if (!row) return null;
			const entry = claimed.parse(row);
			claims.set(entry.value, owner);
			return entry;
		},

		/** Extends a claim this instance holds; false once it expired or was taken. */
		async renew(value: string, tx: Executor = executor): Promise<boolean> {
			const owner = claims.get(value);
			if (owner === undefined) return false;
			const rows = await tx.rows(sql`
				UPDATE runtime_queue_entry SET claimed_until = now() + make_interval(secs => ${CLAIM_SECONDS})
				WHERE queue = ${name} AND value = ${value} AND claimed_by = ${owner} AND claimed_until > now()
				RETURNING id
			`);
			if (rows.length === 0) claims.delete(value);
			return rows.length > 0;
		},

		/** Gives a claimed entry back to the queue unchanged. */
		async release(value: string): Promise<boolean> {
			const owner = claims.get(value);
			if (owner === undefined) return false;
			claims.delete(value);
			const rows = await executor.rows(sql`
				UPDATE runtime_queue_entry SET claimed_by = NULL, claimed_until = NULL
				WHERE queue = ${name} AND value = ${value} AND claimed_by = ${owner} RETURNING id
			`);
			return rows.length > 0;
		},

		/** Removes a finished entry, only while this instance's claim is still valid. */
		async ack(value: string, tx: Executor = executor): Promise<boolean> {
			const owner = claims.get(value);
			if (owner === undefined) return false;
			const rows = await tx.rows(sql`
				DELETE FROM runtime_queue_entry
				WHERE queue = ${name} AND value = ${value} AND claimed_by = ${owner} AND claimed_until > now()
				RETURNING id
			`);
			claims.delete(value);
			return rows.length > 0;
		},

		/** Removes an entry whoever claims it: a user or domain decision, not a worker's acknowledgment. */
		async discard(value: string, tx: Executor | Database = executor): Promise<boolean> {
			claims.delete(value);
			const rows = await tx.rows(
				sql`DELETE FROM runtime_queue_entry WHERE queue = ${name} AND value = ${value} RETURNING id`,
			);
			return rows.length > 0;
		},

		async clear(): Promise<void> {
			await atomic(executor, async (tx) => {
				await tx.rows(sql`
					INSERT INTO runtime_queue_state (queue, next_position) VALUES (${name}, 1) ON CONFLICT (queue) DO NOTHING
				`);
				await tx.rows(sql`SELECT 1 FROM runtime_queue_state WHERE queue = ${name} FOR UPDATE`);
				await tx.rows(sql`DELETE FROM runtime_queue_entry WHERE queue = ${name}`);
				await tx.rows(sql`UPDATE runtime_queue_state SET next_position = 1 WHERE queue = ${name}`);
			});
		},

		/**
		 * Keeps a claim alive while work runs (RuntimeQueue.keepalive): renews it every CLAIM_SECONDS / 3 and
		 * rejects when the claim was lost, so the caller does not acknowledge work another worker took over.
		 */
		async keepalive<T>(value: string, work: () => Promise<T>): Promise<T> {
			let lost = false;
			let renewalError: unknown;
			const timer = setInterval(
				() => {
					api.renew(value).then(
						(ok) => {
							if (!ok) lost = true;
						},
						(error: unknown) => {
							renewalError = error;
						},
					);
				},
				(CLAIM_SECONDS / 3) * 1000,
			);
			try {
				const result = await work();
				if (renewalError !== undefined) throw renewalError;
				if (lost || !(await api.renew(value))) throw new QueueClaimExpired("Queue claim expired during processing");
				return result;
			} finally {
				clearInterval(timer);
			}
		},
	};
	return api;
}
