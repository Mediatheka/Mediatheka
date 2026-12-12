import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import type { PgBoss } from "pg-boss";
import { z } from "zod";
import type { Database, Executor } from "../db/client.ts";
import type { TaskName } from "./catalog.ts";
import { bossDb } from "./claim.ts";
import type { JobDefinition } from "./job.ts";

/**
 * What every pg-boss job of a task carries: the run's task ID, which the API returned, the job's data, and the
 * attempts the run used before this delivery. The runner keeps that count itself, because a resumed run gets a new
 * pg-boss job (claim.ts) and pg-boss's retry_count counts claims, not attempts.
 */
export const envelope = z.object({
	task_id: z.string().min(1).max(64),
	data: z.unknown(),
	attempt: z.number().int().nonnegative().default(0),
});
export type Envelope = z.input<typeof envelope>;

export type JobRegistry = ReadonlyMap<TaskName, JobDefinition>;

export function registry(definitions: readonly JobDefinition[]): JobRegistry {
	const map = new Map<TaskName, JobDefinition>();
	for (const definition of definitions) {
		if (map.has(definition.name)) throw new Error(`job ${definition.name} is defined twice`);
		map.set(definition.name, definition);
	}
	return map;
}

export class UnknownTaskError extends Error {
	constructor(name: string) {
		super(`unknown task: ${name}`);
		this.name = "UnknownTaskError";
	}
}

/** Sends one job inside the caller's transaction, so the job and its task_run change commit together. */
export async function sendJob(
	boss: PgBoss,
	executor: Executor,
	name: TaskName,
	job: Envelope,
	options: { id?: string } = {},
): Promise<string> {
	const id = await boss.send(name, job, { ...options, db: bossDb(executor) });
	if (id === null) throw new Error(`pg-boss did not accept job ${name} for task ${job.task_id}`);
	return id;
}

/** Enqueueing and stopping, for the web process and for handlers that start follow-up tasks. */
export function createTaskQueue({ database, boss, jobs }: { database: Database; boss: PgBoss; jobs: JobRegistry }) {
	return {
		/**
		 * Queues an allowlisted task with validated data and records it as PENDING in one transaction
		 * (django:task/jobs.py enqueue_task); returns the task ID, which is also the pg-boss ID of the run's first job.
		 */
		async enqueue(name: TaskName, data: unknown = {}, executor?: Executor): Promise<string> {
			const definition = jobs.get(name);
			if (!definition) throw new UnknownTaskError(name);
			const parsed = definition.schema.parse(data);
			const taskId = randomUUID();
			const work = async (tx: Executor) => {
				await tx.rows(sql`
					INSERT INTO task_run (task_id, name, status, interruptions, data)
					VALUES (${taskId}, ${name}, 'PENDING', 0, ${JSON.stringify(parsed ?? {})}::jsonb)
				`);
				await sendJob(boss, tx, name, { task_id: taskId, data: parsed }, { id: taskId });
			};
			if (executor) await work(executor);
			else await database.transaction(work);
			return taskId;
		},

		/** Asks a run to stop at its next checkpoint, or before it starts (TaskCommand.stop). */
		async requestStop(taskId: string): Promise<void> {
			await database.rows(sql`UPDATE task_run SET command = 'STOP' WHERE task_id = ${taskId}`);
		},
	};
}

export type TaskQueue = ReturnType<typeof createTaskQueue>;
