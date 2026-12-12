import { sql } from "drizzle-orm";
import type { PgBoss } from "pg-boss";
import { z } from "zod";
import type { Executor } from "../db/client.ts";
import { setMessage } from "../runtime/messages.ts";
import { retryLimit, TASK_CONFIG, type TaskName } from "./catalog.ts";
import { type Claim, claimNext, endClaim, holdsClaim, sendNext, type Transact } from "./claim.ts";
import { type JobContext, type JobDefinition, type ProgressOptions, RetryJob } from "./job.ts";
import { envelope, type JobRegistry } from "./queue.ts";

// The task_run lifecycle of one run, ported from django:task/jobs.py execute() and TaskContext:
// PENDING → STARTED → SUCCESS, FAILURE, REVOKED or RETRY. A delivery starts in the transaction that claims its job,
// and its outcome commits in one transaction with the end of the claim, so pg-boss and task_run never disagree
// about whether a run ended. Every write is fenced to the claim (claim.ts).

export type TaskStatus = "PENDING" | "STARTED" | "SUCCESS" | "FAILURE" | "RETRY" | "REVOKED";

export const TERMINAL: ReadonlySet<string> = new Set<TaskStatus>(["SUCCESS", "FAILURE", "REVOKED"]);

const RETRY_DELAY_SECONDS = 60;

/** Django's JobState.set_status: date_done is set for terminal states and cleared otherwise. */
export async function setStatus(
	executor: Executor,
	taskId: string,
	status: TaskStatus,
	{ result = null, traceback = null }: { result?: string | null; traceback?: string | null } = {},
): Promise<void> {
	await executor.rows(sql`
		UPDATE task_run SET status = ${status}, result = ${result}, traceback = ${traceback},
			date_done = CASE WHEN ${TERMINAL.has(status)} THEN now() END
		WHERE task_id = ${taskId}
	`);
}

const runRow = z.object({ status: z.string(), command: z.string().nullable() });

async function readRun(executor: Executor, taskId: string, { lock = false } = {}) {
	const [row] = await executor.rows(
		lock
			? sql`SELECT status, command FROM task_run WHERE task_id = ${taskId} FOR UPDATE`
			: sql`SELECT status, command FROM task_run WHERE task_id = ${taskId}`,
	);
	return row === undefined ? undefined : runRow.parse(row);
}

/** One started delivery of a run. */
export type Delivery = {
	claim: Claim;
	name: TaskName;
	taskId: string;
	/** The job's data as the job's schema parsed it. */
	data: unknown;
	/** Attempts the run used before this one. */
	attempt: number;
};

export type Started = { delivery: Delivery; definition: JobDefinition } | { delivery: undefined };

/**
 * Claims the next job of a queue and decides in the same transaction whether its run starts: a run stopped before
 * it started, one that already ended, or invalid data end the claim without running. undefined: nothing was ready.
 */
export async function startNext(
	transact: Transact,
	boss: PgBoss,
	jobs: JobRegistry,
	name: TaskName,
	log: (line: string) => void = () => {},
): Promise<Started | undefined> {
	return transact(async (tx) => {
		const claim = await claimNext(tx, boss, name);
		if (claim === undefined) return undefined;
		const [job] = await tx.rows(sql`SELECT data FROM pgboss.job WHERE name = ${name} AND id = ${claim.id}::uuid`);
		const definition = jobs.get(name);
		const parsed = envelope.safeParse(job?.data);
		if (!definition || !parsed.success) {
			log(`job ${claim.id} of ${name} has no task ID or no definition; failed`);
			await endClaim(tx, claim, "failed", "unreadable job");
			return { delivery: undefined };
		}
		const { task_id: taskId, data, attempt } = parsed.data;
		await tx.rows(sql`
			INSERT INTO task_run (task_id, name, status, interruptions) VALUES (${taskId}, ${name}, 'PENDING', 0)
			ON CONFLICT (task_id) DO NOTHING
		`);
		// Locked until the start commits: a stop requested meanwhile waits and then finds the run STARTED.
		const run = await readRun(tx, taskId, { lock: true });
		if (run !== undefined && TERMINAL.has(run.status)) {
			log(`Task ${name} id=${taskId} already ended ${run.status}; not run again`);
			await endClaim(tx, claim, "completed", "run already ended");
			return { delivery: undefined };
		}
		if (run?.command === "STOP") {
			log(`Task ${name} id=${taskId} stopped before execution`);
			await setStatus(tx, taskId, "REVOKED", { result: "Task stopped before execution" });
			await endClaim(tx, claim, "completed");
			return { delivery: undefined };
		}
		const valid = definition.schema.safeParse(data);
		if (!valid.success) {
			const result = `Invalid task data: ${z.prettifyError(valid.error)}`;
			await setStatus(tx, taskId, "FAILURE", { result });
			await endClaim(tx, claim, "failed", result);
			return { delivery: undefined };
		}
		// A run queued before task_run kept its data gets it now, so a failure can be retried the same way.
		await tx.rows(sql`
			UPDATE task_run SET status = 'STARTED', data = coalesce(data, ${JSON.stringify(valid.data ?? {})}::jsonb)
			WHERE task_id = ${taskId}
		`);
		log(`Task ${name} id=${taskId} started`);
		return { definition, delivery: { claim, name, taskId, data: valid.data, attempt } };
	});
}

/** Runs a started delivery's handler and commits its outcome with the end of its claim; never throws for the task. */
export async function finishDelivery(
	transact: Transact,
	boss: PgBoss,
	definition: JobDefinition,
	delivery: Delivery,
	log: (line: string) => void = () => {},
): Promise<void> {
	const { name, taskId, claim } = delivery;
	let outcome: { result: string | null | undefined } | { error: unknown };
	try {
		outcome = { result: await definition.run(delivery.data, createContext(transact, delivery)) };
	} catch (error) {
		outcome = { error };
	}
	await transact(async (tx) => {
		if (!(await holdsClaim(tx, claim))) {
			log(`Task ${name} id=${taskId} lost its claim to another worker; its outcome is dropped`);
			return;
		}
		const run = await readRun(tx, taskId, { lock: true });
		if ("error" in outcome) {
			await settleError(tx, boss, delivery, outcome.error, run?.command ?? null, log);
			return;
		}
		if (run?.command === "STOP" || run?.status === "REVOKED") {
			await setStatus(tx, taskId, "REVOKED", { result: "Task stopped" });
		} else {
			await setStatus(tx, taskId, "SUCCESS", { result: outcome.result ?? null });
		}
		await endClaim(tx, claim, "completed");
		log(`Task ${name} id=${taskId} finished`);
	});
}

async function settleError(
	tx: Executor,
	boss: PgBoss,
	{ name, taskId, claim, attempt }: Delivery,
	error: unknown,
	command: string | null,
	log: (line: string) => void,
): Promise<void> {
	if (error instanceof RetryJob) {
		log(`Task ${name} id=${taskId} retry requested`);
		if (attempt < retryLimit(name)) {
			await tx.rows(sql`UPDATE task_run SET status = 'RETRY' WHERE task_id = ${taskId}`);
			await endClaim(tx, claim, "failed", error.message);
			await sendNext(tx, boss, claim, { attempt: attempt + 1, startAfterSeconds: RETRY_DELAY_SECONDS });
			return;
		}
		await setStatus(tx, taskId, "FAILURE", { result: "Retry limit reached" });
		await endClaim(tx, claim, "failed", "Retry limit reached");
		return;
	}
	if (command === "STOP") {
		await setStatus(tx, taskId, "REVOKED", { result: "Task stopped" });
		await endClaim(tx, claim, "completed");
		return;
	}
	// Errors can carry cookies, credentials and signed URLs: the log names only the error's type.
	const type = error instanceof Error ? error.name : typeof error;
	log(`Task ${name} id=${taskId} failed (${type})`);
	const message = error instanceof Error ? error.message : String(error);
	const traceback = error instanceof Error ? (error.stack ?? null) : null;
	await setStatus(tx, taskId, "FAILURE", { result: message, traceback });
	await endClaim(tx, claim, "failed", message);
}

/**
 * The handler context: TaskContext.send_progress and is_stopped of django:task/jobs.py. Once the claim is gone,
 * progress writes nothing and checkpoint reports a stop, so a worker that was taken over ends its handler.
 */
export function createContext(transact: Transact, { name, taskId, claim, attempt }: Delivery): JobContext {
	let stopped = false;
	return {
		taskId,
		name,
		retryCount: attempt,
		async progress(lines: readonly string[], options: ProgressOptions = {}) {
			await transact(async (tx) => {
				if (!(await holdsClaim(tx, claim))) return;
				const run = await readRun(tx, taskId);
				const config = TASK_CONFIG[name];
				const message: Record<string, unknown> = {
					...config,
					level: options.level ?? "info",
					id: taskId,
					...(run ? { command: run.command } : {}),
					messages: [...lines],
					progress: options.progress ?? false,
				};
				if (options.title) message.title = options.title;
				if (options.youtubeId) message.youtube_id = options.youtubeId;
				await setMessage(tx, `message:${config.group}:${taskId.split("-")[0]}`, message, 60);
				await tx.rows(sql`UPDATE task_run SET progress = ${JSON.stringify(message)}::jsonb WHERE task_id = ${taskId}`);
			});
		},
		async checkpoint() {
			// A stop noticed once stays: the REVOKED written below must not let the next check go on.
			if (stopped) return true;
			stopped = await transact(async (tx) => {
				if (!(await holdsClaim(tx, claim))) return true;
				const revoked = await tx.rows(sql`
					UPDATE task_run SET status = 'REVOKED', date_done = now()
					WHERE task_id = ${taskId} AND command = 'STOP' AND status IN ('PENDING', 'STARTED')
					RETURNING task_id
				`);
				return revoked.length > 0;
			});
			return stopped;
		},
	};
}
