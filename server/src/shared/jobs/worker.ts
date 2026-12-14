import { type Clock, type PgBoss, systemClock } from "pg-boss";
import type { Database } from "../db/client.ts";
import { ensureQueues } from "./boss.ts";
import type { TaskName } from "./catalog.ts";
import { type Claim, type Transact, transactor } from "./claim.ts";
import type { JobRegistry } from "./queue.ts";
import { type Recovered, recoverStalledJobs } from "./recovery.ts";
import { finishDelivery, type Started, startNext } from "./run.ts";
import { enqueueTranslatedJobs } from "./translated.ts";

export type WorkerOptions = {
	database: Database;
	boss: PgBoss;
	jobs: JobRegistry;
	/** The clock of the worker's timers and of pg-boss's time; tests share pg-boss's TestClock. */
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
	/**
	 * Stops taking jobs on every queue at once, waits for the runs in progress while their heartbeats go on, then
	 * stops the timers; the caller stops pg-boss.
	 */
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

/**
 * The worker role: works every task queue, keeps its jobs' heartbeats and recovers jobs of lost workers. One loop
 * claims jobs for all queues, and only after it reserved a free slot, so no job waits claimed but not started.
 */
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
	const transact = transactor(database, clock);
	await ensureQueues(boss, queues);
	await enqueueTranslatedJobs({ database, boss, jobs, log });

	const holding = new Map<string, Claim>();
	const reserve = slots(concurrency);
	const running = new Set<Promise<void>>();
	let stopping = false;
	// A fetch already in flight can see a job queued after stop(). Roll back its claim
	// and task status together, without interrupting jobs that have already started.
	const draining = new Error("worker is draining");
	const claimWhileRunning: Transact = (work) =>
		transact(async (tx) => {
			const result = await work(tx);
			if (stopping) throw draining;
			return result;
		});
	let wake = () => {};
	const stopped = new Promise<undefined>((resolve) => {
		wake = () => resolve(undefined);
	});
	const pause = (ms: number) =>
		Promise.race([
			stopped,
			new Promise<void>((resolve) => {
				clock.setTimeout(resolve, ms);
			}),
		]);

	const run = (started: Extract<Started, { definition: unknown }>, release: () => void) => {
		const { claim } = started.delivery;
		holding.set(claim.id, claim);
		const work: Promise<void> = finishDelivery(transact, boss, started.definition, started.delivery, log)
			.catch((error: unknown) =>
				log(
					`job ${claim.id} of ${claim.name} could not settle: ${error instanceof Error ? error.message : String(error)}`,
				),
			)
			.finally(() => {
				holding.delete(claim.id);
				running.delete(work);
				release();
			});
		running.add(work);
	};

	const loop = (async () => {
		let next = 0;
		while (!stopping) {
			const release = await Promise.race([reserve(), stopped]);
			if (release === undefined || stopping) {
				release?.();
				break;
			}
			let claimed = false;
			let started: Extract<Started, { definition: unknown }> | undefined;
			for (let offset = 0; offset < queues.length && !stopping && started === undefined; offset++) {
				const name = queues[(next + offset) % queues.length] as TaskName;
				try {
					const result = await startNext(claimWhileRunning, boss, jobs, name, log);
					if (result === undefined) continue;
					claimed = true;
					// The next round starts after this queue, so one busy queue cannot starve the others.
					next = (next + offset + 1) % queues.length;
					if (result.delivery !== undefined) started = result;
				} catch (error) {
					if (error === draining) break;
					log(`claiming a job of ${name} failed: ${error instanceof Error ? error.message : String(error)}`);
				}
			}
			if (started !== undefined) run(started, release);
			else {
				release();
				if (!claimed) await pause(pollingIntervalSeconds * 1000);
			}
		}
	})();

	const heartbeat = async () => {
		const byQueue = new Map<TaskName, Claim[]>();
		for (const claim of holding.values()) byQueue.set(claim.name, [...(byQueue.get(claim.name) ?? []), claim]);
		// Fenced to the claims this worker holds: a claim another worker took over is not refreshed.
		for (const [name, claims] of byQueue) {
			await boss.touch(
				name,
				claims.map(({ id, retryCount }) => ({ id, retryCount })),
			);
		}
	};
	const recover = async () => {
		await heartbeat();
		const recovered = await recoverStalledJobs(transact, boss, { queues, ownJobIds: [...holding.keys()] });
		for (const job of recovered) {
			log(
				`recovered task ${job.taskId ?? "?"} (${job.name}) of a lost worker: ${job.action}, interruptions ${job.interruptions}`,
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
	// The first pass ends before the worker reports ready, so a caller's own pass never races it.
	await recover().catch((error: unknown) =>
		log(`stall recovery failed: ${error instanceof Error ? error.message : String(error)}`),
	);

	return {
		held: () => [...holding.keys()],
		heartbeat,
		recover,
		async stop() {
			stopping = true;
			wake();
			await loop;
			// The heartbeat goes on while the runs finish, or another worker would take them over.
			await Promise.allSettled([...running]);
			for (const timer of timers) clock.clearInterval(timer);
		},
	};
}
