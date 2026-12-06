import { type Clock, type JobResult, type JobWithMetadata, type PgBoss, systemClock } from "pg-boss";
import type { Database } from "../db/client.ts";
import { ensureQueues } from "./boss.ts";
import { EXCLUSIVE_TASKS, type TaskName } from "./catalog.ts";
import { envelope, type JobRegistry } from "./queue.ts";
import { type Recovered, recoverStalledJobs } from "./recovery.ts";
import { type Outcome, runDelivery } from "./run.ts";
import { enqueueTranslatedJobs } from "./translated.ts";

export type WorkerOptions = {
	database: Database;
	boss: PgBoss;
	jobs: JobRegistry;
	/** The clock of the heartbeat and recovery timers; tests share pg-boss's TestClock. */
	clock?: Clock;
	/** Runs at once across all tasks, as the Django worker's concurrency=4. */
	concurrency?: number;
	/** How often the worker refreshes the heartbeat of the jobs it holds. */
	heartbeatSeconds?: number;
	/** How often it looks for stalled jobs of lost workers (Django: every minute). */
	recoverySeconds?: number;
	pollingIntervalSeconds?: number;
	log?: (line: string) => void;
};

export type Worker = {
	/** IDs of the pg-boss jobs this worker holds now. */
	held(): string[];
	heartbeat(): Promise<void>;
	recover(): Promise<Recovered[]>;
	/** Stops taking jobs and stops the timers; the caller stops pg-boss. */
	stop(): Promise<void>;
};

function slots(size: number): () => Promise<() => void> {
	let free = size;
	const waiting: (() => void)[] = [];
	return async () => {
		if (free > 0) free--;
		else await new Promise<void>((resolve) => waiting.push(resolve));
		let released = false;
		return () => {
			if (released) return;
			released = true;
			const next = waiting.shift();
			if (next) next();
			else free++;
		};
	};
}

const SETTLE: Record<Outcome["outcome"], JobResult["status"]> = {
	completed: "completed",
	// pg-boss retries a failed job while it has retries left; only downloads have any.
	retry: "failed",
	// Terminal even with retries left: Procrastinate retried only on an explicit retry request.
	failed: "deadletter",
};

/** The worker role: works every task queue, keeps its jobs' heartbeats and recovers jobs of lost workers. */
export async function startWorker({
	database,
	boss,
	jobs,
	clock = systemClock,
	concurrency = 4,
	heartbeatSeconds = 30,
	recoverySeconds = 60,
	pollingIntervalSeconds = 2,
	log = console.log,
}: WorkerOptions): Promise<Worker> {
	const queues = [...jobs.keys()];
	await ensureQueues(boss, queues);
	await enqueueTranslatedJobs({ database, boss, jobs, log });

	const holding = new Map<string, TaskName>();
	const acquire = slots(concurrency);

	const work = async (name: TaskName, job: JobWithMetadata<unknown>): Promise<JobResult> => {
		const definition = jobs.get(name);
		const parsed = envelope.safeParse(job.data);
		if (!definition || !parsed.success) {
			log(`job ${job.id} of ${name} has no task ID or no definition; failed`);
			return { id: job.id, status: "deadletter", output: { message: "unreadable job" } };
		}
		holding.set(job.id, name);
		try {
			const { outcome, message } = await runDelivery(
				database,
				definition,
				{
					name,
					taskId: parsed.data.task_id,
					data: parsed.data.data,
					retryCount: job.retryCount,
					retryLimit: job.retryLimit,
				},
				{ acquire, log },
			);
			return { id: job.id, status: SETTLE[outcome], output: message === undefined ? {} : { message } };
		} finally {
			holding.delete(job.id);
		}
	};

	for (const name of queues) {
		await boss.work(
			name,
			{
				batchSize: 1,
				includeMetadata: true,
				perJobResults: true,
				pollingIntervalSeconds,
				localConcurrency: EXCLUSIVE_TASKS.has(name) ? 1 : concurrency,
			},
			async (batch) => Promise.all(batch.map((job) => work(name, job))),
		);
	}

	const heartbeat = async () => {
		const byQueue = new Map<TaskName, string[]>();
		for (const [id, name] of holding) byQueue.set(name, [...(byQueue.get(name) ?? []), id]);
		for (const [name, ids] of byQueue) await boss.touch(name, ids);
	};
	const recover = async () => {
		await heartbeat();
		const recovered = await recoverStalledJobs(boss.getDb(), { queues, ownJobIds: [...holding.keys()] });
		for (const job of recovered) {
			log(
				`recovered task ${job.taskId ?? "?"} (${job.name}) of a lost worker: ${job.resumed ? "resumes" : "failed"}, interruptions ${job.interruptions}`,
			);
		}
		return recovered;
	};
	const guarded = (what: string, task: () => Promise<unknown>) => () => {
		task().catch((error: unknown) => log(`${what} failed: ${error instanceof Error ? error.message : String(error)}`));
	};
	const timers = [
		clock.setInterval(guarded("heartbeat", heartbeat), heartbeatSeconds * 1000),
		clock.setInterval(guarded("stall recovery", recover), recoverySeconds * 1000),
	];
	guarded("stall recovery", recover)();

	return {
		held: () => [...holding.keys()],
		heartbeat,
		recover,
		async stop() {
			for (const timer of timers) clock.clearInterval(timer);
			for (const name of queues) await boss.offWork(name);
		},
	};
}
