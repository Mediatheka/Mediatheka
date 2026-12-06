import { setTimeout as sleep } from "node:timers/promises";
import { sql } from "drizzle-orm";
import { z } from "zod";
import type { Executor } from "../db/client.ts";
import type { TaskName } from "./catalog.ts";
import { defineJob, type JobContext, type JobDefinition, type JobResult } from "./job.ts";

/** A job for tests: the real runner with a handler the test controls; data is any object. */
export function testJob(
	name: TaskName,
	handler: (data: unknown, context: JobContext) => Promise<JobResult>,
): JobDefinition {
	return defineJob(name, z.looseObject({}), handler);
}

/** A promise the test resolves later. */
export function gate<T = void>() {
	let open: (value: T) => void = () => {};
	const promise = new Promise<T>((resolve) => {
		open = resolve;
	});
	return { promise, open };
}

/** Polls until check returns a value other than undefined; for effects of job handlers on real time. */
export async function waitFor<T>(check: () => Promise<T | undefined>, what: string, timeoutMs = 15_000): Promise<T> {
	const until = Date.now() + timeoutMs;
	for (;;) {
		const value = await check();
		if (value !== undefined) return value;
		if (Date.now() > until) throw new Error(`timed out waiting for ${what}`);
		await sleep(50);
	}
}

const run = z.object({
	task_id: z.string(),
	name: z.string(),
	status: z.string(),
	result: z.string().nullable(),
	traceback: z.string().nullable(),
	date_done: z.unknown(),
	command: z.string().nullable(),
	progress: z.unknown(),
	interruptions: z.coerce.number(),
	payload: z.unknown(),
});
export type TaskRunRow = z.infer<typeof run>;

export async function readTaskRun(executor: Executor, taskId: string): Promise<TaskRunRow | undefined> {
	const [row] = await executor.rows(sql`
		SELECT task_id, name, status, result, traceback, date_done, command, progress, interruptions, payload
		FROM task_run WHERE task_id = ${taskId}
	`);
	return row === undefined ? undefined : run.parse(row);
}

/** Waits until the run has the status; returns the row. */
export function waitForStatus(executor: Executor, taskId: string, status: string, timeoutMs?: number) {
	return waitFor(
		async () => {
			const row = await readTaskRun(executor, taskId);
			return row?.status === status ? row : undefined;
		},
		`task ${taskId} to be ${status}`,
		timeoutMs,
	);
}

const job = z.object({
	id: z.string(),
	name: z.string(),
	state: z.string(),
	retry_count: z.coerce.number(),
	started_on: z.unknown(),
	heartbeat_on: z.coerce.date().nullable(),
	data: z.unknown(),
});

/** pg-boss's rows of a task, read for assertions only. */
export async function readJobs(executor: Executor, name: TaskName) {
	return z.array(job).parse(
		await executor.rows(
			sql`SELECT id::text AS id, name, state::text AS state, retry_count, started_on, heartbeat_on, data
					FROM pgboss.job WHERE name = ${name} ORDER BY created_on`,
		),
	);
}
