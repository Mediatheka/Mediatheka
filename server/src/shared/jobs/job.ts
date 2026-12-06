import type { z } from "zod";
import type { TaskName } from "./catalog.ts";

export type ProgressOptions = {
	/** Fraction done from 0 to 1; false (the default) for none, as in Django's send_progress. */
	progress?: number | false;
	title?: string;
	level?: "info" | "error";
	youtubeId?: string;
};

/** What a job handler gets besides its data. */
export type JobContext = {
	/** The API task ID (task_run.task_id); a run keeps it across retries and resumes. */
	readonly taskId: string;
	readonly name: TaskName;
	/** Attempts this run used before the current one: 0 on the first. */
	readonly retryCount: number;
	/** Shows progress in the task list and as an in-app notification for 60 seconds. */
	progress(lines: readonly string[], options?: ProgressOptions): Promise<void>;
	/**
	 * Cooperative stop: true once a stop was requested, and from then on. The handler returns at its next
	 * opportunity; the run then ends as REVOKED with "Task stopped".
	 */
	checkpoint(): Promise<boolean>;
};

/** The result message of a run, shown in the task list; nothing for none. */
export type JobResult = string | null | undefined;

export type JobDefinition = Readonly<{
	name: TaskName;
	/** Validates job data before it is queued and again before it runs. */
	schema: z.ZodType;
	/** Names of Django's positional arguments, in order, for jobs translated from Procrastinate payloads. */
	positional: readonly string[];
	run(data: unknown, context: JobContext): Promise<JobResult>;
}>;

/** One job type: its task name, the Zod schema of its data and its handler. */
export function defineJob<Schema extends z.ZodType>(
	name: TaskName,
	schema: Schema,
	handler: (data: z.output<Schema>, context: JobContext) => Promise<JobResult>,
	options: { positional?: readonly string[] } = {},
): JobDefinition {
	return {
		name,
		schema,
		positional: options.positional ?? [],
		run: (data, context) => handler(schema.parse(data), context),
	};
}

/**
 * Thrown by a handler that wants another attempt in 60 seconds (Procrastinate's JobRetry); only downloads do.
 * After the third attempt the run fails with "Retry limit reached".
 */
export class RetryJob extends Error {
	constructor(message = "retry requested") {
		super(message);
		this.name = "RetryJob";
	}
}

/** The handler of a task whose body is not ported to the new server yet. */
export class NotPortedError extends Error {
	constructor(name: TaskName) {
		super(`task ${name} is not ported to the new server yet`);
		this.name = "NotPortedError";
	}
}

/** A job of a task the new server cannot run yet: it fails clearly instead of pretending to work. */
export function notPortedYet(name: TaskName): JobDefinition["run"] {
	return async () => {
		throw new NotPortedError(name);
	};
}
