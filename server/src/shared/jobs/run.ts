import { sql } from "drizzle-orm";
import { z } from "zod";
import type { Executor } from "../db/client.ts";
import { setMessage } from "../runtime/messages.ts";
import { TASK_CONFIG, type TaskName } from "./catalog.ts";
import { type JobContext, type JobDefinition, type ProgressOptions, RetryJob } from "./job.ts";

// The task_run lifecycle of one run, ported from backend/task/jobs.py execute() and TaskContext:
// PENDING → STARTED → SUCCESS, FAILURE, REVOKED or RETRY. Independent of pg-boss, so it is tested as a plain function.

export type TaskStatus = "PENDING" | "STARTED" | "SUCCESS" | "FAILURE" | "RETRY" | "REVOKED";

const TERMINAL: ReadonlySet<TaskStatus> = new Set(["SUCCESS", "FAILURE", "REVOKED"]);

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

async function readRun(executor: Executor, taskId: string) {
	const [row] = await executor.rows(sql`SELECT status, command FROM task_run WHERE task_id = ${taskId}`);
	return row === undefined ? undefined : runRow.parse(row);
}

/** One delivery of a job: what pg-boss knows about it. */
export type Delivery = {
	name: TaskName;
	taskId: string;
	data: unknown;
	retryCount: number;
	retryLimit: number;
};

/**
 * completed: the run ended (SUCCESS or REVOKED). retry: pg-boss tries again later (RETRY).
 * failed: the run ended in FAILURE and is not retried; it needs an explicit new start.
 */
export type Outcome = { outcome: "completed" | "retry" | "failed"; message?: string };

export type RunOptions = {
	/** Waits for a free worker slot and returns its release; the run counts as started only after it. */
	acquire?: () => Promise<() => void>;
	log?: (line: string) => void;
};

/** Runs one delivery and records its lifecycle in task_run; never throws for a failure of the task itself. */
export async function runDelivery(
	executor: Executor,
	definition: JobDefinition,
	delivery: Delivery,
	{ acquire, log = () => {} }: RunOptions = {},
): Promise<Outcome> {
	const { name, taskId } = delivery;
	await executor.rows(sql`
		INSERT INTO task_run (task_id, name, status, interruptions) VALUES (${taskId}, ${name}, 'STARTED', 0)
		ON CONFLICT (task_id) DO NOTHING
	`);
	if ((await readRun(executor, taskId))?.command === "STOP") {
		log(`Task ${name} id=${taskId} stopped before execution`);
		await setStatus(executor, taskId, "REVOKED", { result: "Task stopped before execution" });
		return { outcome: "completed" };
	}
	const parsed = definition.schema.safeParse(delivery.data);
	if (!parsed.success) {
		const result = `Invalid task data: ${z.prettifyError(parsed.error)}`;
		await setStatus(executor, taskId, "FAILURE", { result });
		return { outcome: "failed", message: result };
	}

	const release = acquire ? await acquire() : () => {};
	try {
		await executor.rows(sql`UPDATE task_run SET status = 'STARTED' WHERE task_id = ${taskId}`);
		log(`Task ${name} id=${taskId} started`);
		let result: string | null | undefined;
		try {
			result = await definition.run(parsed.data, createContext(executor, delivery));
		} catch (error) {
			return await settleError(executor, delivery, error, log);
		}
		const run = await readRun(executor, taskId);
		if (run?.command === "STOP" || run?.status === "REVOKED") {
			await setStatus(executor, taskId, "REVOKED", { result: "Task stopped" });
		} else {
			await setStatus(executor, taskId, "SUCCESS", { result: result ?? null });
		}
		log(`Task ${name} id=${taskId} finished`);
		return { outcome: "completed" };
	} finally {
		release();
	}
}

async function settleError(
	executor: Executor,
	{ name, taskId, retryCount, retryLimit }: Delivery,
	error: unknown,
	log: (line: string) => void,
): Promise<Outcome> {
	if (error instanceof RetryJob) {
		log(`Task ${name} id=${taskId} retry requested`);
		if (retryCount < retryLimit) {
			await executor.rows(sql`UPDATE task_run SET status = 'RETRY' WHERE task_id = ${taskId}`);
			return { outcome: "retry", message: error.message };
		}
		await setStatus(executor, taskId, "FAILURE", { result: "Retry limit reached" });
		return { outcome: "failed", message: "Retry limit reached" };
	}
	if ((await readRun(executor, taskId))?.command === "STOP") {
		await setStatus(executor, taskId, "REVOKED", { result: "Task stopped" });
		return { outcome: "completed" };
	}
	// Errors can carry cookies, credentials and signed URLs: the log names only the error's type.
	const type = error instanceof Error ? error.name : typeof error;
	log(`Task ${name} id=${taskId} failed (${type})`);
	const message = error instanceof Error ? error.message : String(error);
	const traceback = error instanceof Error ? (error.stack ?? null) : null;
	await setStatus(executor, taskId, "FAILURE", { result: message, traceback });
	return { outcome: "failed", message };
}

/** The handler context: TaskContext.send_progress and is_stopped of backend/task/jobs.py. */
export function createContext(executor: Executor, { name, taskId, retryCount }: Delivery): JobContext {
	let stopped = false;
	return {
		taskId,
		name,
		retryCount,
		async progress(lines: readonly string[], options: ProgressOptions = {}) {
			const run = await readRun(executor, taskId);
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
			await setMessage(executor, `message:${config.group}:${taskId.split("-")[0]}`, message, 60);
			await executor.rows(
				sql`UPDATE task_run SET progress = ${JSON.stringify(message)}::jsonb WHERE task_id = ${taskId}`,
			);
		},
		async checkpoint() {
			// A stop noticed once stays: the REVOKED written below must not let the next check go on.
			if (stopped) return true;
			const revoked = await executor.rows(sql`
				UPDATE task_run SET status = 'REVOKED', date_done = now()
				WHERE task_id = ${taskId} AND command = 'STOP' AND status IN ('PENDING', 'STARTED')
				RETURNING task_id
			`);
			stopped = revoked.length > 0;
			return stopped;
		},
	};
}
