import { type ChildProcess, spawn } from "node:child_process";
import { once } from "node:events";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { sql } from "drizzle-orm";
import { type PgBoss, TestClock } from "pg-boss";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { connectPostgres, type Database, type PostgresSettings } from "../db/client.ts";
import { migrateAtStartup } from "../db/startup.ts";
import { holdTestDatabase, postgresSettingsFromUrl, resetDatabase } from "../db/testing.ts";
import { createBoss, ensureQueues } from "./boss.ts";
import { DOWNLOAD_TASK, type TaskName } from "./catalog.ts";
import { transactor } from "./claim.ts";
import { createTaskQueue, registry, type TaskQueue } from "./queue.ts";
import { RESUME_DELAY_SECONDS, recoverStalledJobs } from "./recovery.ts";
import { gate, readJobs, readTaskRun, testJob, waitFor, waitForStatus } from "./testing.ts";
import { startWorker, type Worker } from "./worker.ts";

// The worker-loss test the rewrite record requires for worker recovery:
// a real worker process is killed mid-download, and the recovering worker reads its time from pg-boss's TestClock,
// so the 120 seconds pass without waiting. PostgreSQL only: the killed worker is a separate process.

const postgresUrl = process.env.SERVER_TEST_POSTGRES_URL;
if (process.env.CI && !postgresUrl) throw new Error("SERVER_TEST_POSTGRES_URL must be set in CI");
// The returned release runs once the file's tests are done.
// Waiting for the other files may take minutes.
beforeAll(
	async () => (postgresUrl ? await holdTestDatabase(postgresSettingsFromUrl(postgresUrl)) : undefined),
	600_000,
);

const WORKER = fileURLToPath(new URL("./testing/worker-process.ts", import.meta.url));
const QUEUES: TaskName[] = [DOWNLOAD_TASK, "run_backup", "extract_download"];

function startWorkerProcess(url: string): ChildProcess & { output: () => string } {
	// A minimal environment: the database URL and the PATH the runtime may need.
	const child = spawn(process.execPath, [WORKER], {
		env: { PATH: process.env.PATH ?? "", SERVER_TEST_POSTGRES_URL: url },
		stdio: ["ignore", "pipe", "inherit"],
	});
	let output = "";
	child.stdout?.on("data", (chunk: Buffer) => {
		output += chunk.toString();
	});
	return Object.assign(child, { output: () => output });
}

async function kill(child: ChildProcess, signal: NodeJS.Signals): Promise<void> {
	if (child.exitCode !== null || child.signalCode !== null) return;
	const exited = once(child, "exit");
	child.kill(signal);
	await exited;
}

/**
 * Pauses the worker process between its fenced writes: a worker frozen inside one keeps its job row locked, and
 * recovery leaves a locked claim alone until that session ends.
 */
async function pauseOutsideTransaction(child: ChildProcess, database: Database, name: TaskName): Promise<void> {
	for (;;) {
		child.kill("SIGSTOP");
		await sleep(50);
		const free = await database.transaction((tx) =>
			tx.rows(sql`SELECT 1 FROM pgboss.job WHERE name = ${name} AND state = 'active' FOR UPDATE SKIP LOCKED`),
		);
		if (free.length > 0) return;
		child.kill("SIGCONT");
		await sleep(20);
	}
}

async function heartbeatOf(database: Database, name: TaskName): Promise<number> {
	const [job] = (await readJobs(database, name)).filter((row) => row.state === "active");
	if (!job?.heartbeat_on) throw new Error(`no active ${name} job with a heartbeat`);
	return job.heartbeat_on.getTime();
}

describe.skipIf(!postgresUrl)("worker loss on PostgreSQL", () => {
	let settings: PostgresSettings;
	let database: Database;
	let clock: TestClock;
	let boss: PgBoss;
	let queue: TaskQueue;
	let worker: Worker | undefined;
	const children: ChildProcess[] = [];

	beforeEach(async () => {
		settings = postgresSettingsFromUrl(postgresUrl ?? "");
		database = connectPostgres(settings);
		await resetDatabase(database);
		await migrateAtStartup(database);
		// Worker B: the one that survives and runs the recovery passes, on a clock the test moves.
		clock = new TestClock();
		boss = createBoss({ settings }, { role: "worker", clock });
		await boss.start();
		await ensureQueues(boss, QUEUES);
		queue = createTaskQueue({ database, boss, jobs: registry(QUEUES.map((name) => testJob(name, async () => null))) });
		worker = undefined;
	});

	afterEach(async () => {
		for (const child of children.splice(0)) await kill(child, "SIGKILL");
		await worker?.stop();
		await boss.stop({ graceful: false });
		await database.close();
	});

	it("recovers the jobs of a killed worker after 120 seconds, never its own", async () => {
		const download = await queue.enqueue(DOWNLOAD_TASK, {});
		const backup = await queue.enqueue("run_backup", {});
		const workerA = startWorkerProcess(postgresUrl ?? "");
		children.push(workerA);
		await waitForStatus(database, download, "STARTED");
		await waitForStatus(database, backup, "STARTED");
		// Killed mid-download, without a graceful stop.
		await kill(workerA, "SIGKILL");

		const ownRelease = gate();
		const own = await queue.enqueue("extract_download", {});
		worker = await startWorker({
			database,
			boss,
			clock,
			pollingIntervalSeconds: 1,
			log: () => {},
			jobs: registry([
				testJob(DOWNLOAD_TASK, async () => "resumed download"),
				testJob("run_backup", async () => "must not run again"),
				testJob("extract_download", async () => {
					await ownRelease.promise;
					return null;
				}),
			]),
		});
		await waitFor(async () => {
			await clock.tick(1_000);
			return (await readTaskRun(database, own))?.status === "STARTED" ? true : undefined;
		}, "worker B to hold its own job");
		const lastBeat = Math.max(await heartbeatOf(database, DOWNLOAD_TASK), await heartbeatOf(database, "run_backup"));

		// (1) 119 seconds without A's heartbeat: nothing is touched.
		await clock.setTime(lastBeat + 119_000);
		expect(await worker.recover()).toEqual([]);
		expect((await readJobs(database, DOWNLOAD_TASK))[0]?.state).toBe("active");
		expect((await readJobs(database, "run_backup"))[0]?.state).toBe("active");
		expect((await readTaskRun(database, download))?.status).toBe("STARTED");
		expect((await readTaskRun(database, backup))?.status).toBe("STARTED");

		// (2) After 120 seconds: the download resumes without using an attempt, the backup fails for good,
		// and B's own job, whose heartbeat is just as old on B's clock, is left alone.
		await clock.setTime(lastBeat + 120_001);
		const recovered = await worker.recover();
		expect(
			recovered.map(({ name, taskId, resumed, interruptions, action }) => ({
				name,
				taskId,
				resumed,
				interruptions,
				action,
			})),
		).toEqual([
			{ name: DOWNLOAD_TASK, taskId: download, resumed: true, interruptions: 1, action: "resumed" },
			{ name: "run_backup", taskId: backup, resumed: false, interruptions: 0, action: "failed" },
		]);
		expect(await readTaskRun(database, download)).toMatchObject({ status: "RETRY", interruptions: 1 });
		// A's claim ended; the run goes on in a new job, under the same task ID and on the same attempt.
		const [lostJob, resumedJob] = await readJobs(database, DOWNLOAD_TASK);
		expect(lostJob).toMatchObject({ id: download, state: "failed" });
		expect(resumedJob).toMatchObject({ state: "created", retry_count: 0, data: { task_id: download, attempt: 0 } });
		expect(await readTaskRun(database, backup)).toMatchObject({
			status: "FAILURE",
			result: "Worker interrupted; explicit retry required",
			interruptions: 0,
		});
		expect((await readJobs(database, "run_backup"))[0]?.state).toBe("failed");
		expect((await readTaskRun(database, own))?.status).toBe("STARTED");
		expect((await readJobs(database, "extract_download"))[0]?.state).toBe("active");

		// The resumed download runs again under its task ID once A's queue claims could have lapsed, still on its
		// first attempt.
		await clock.setTime(clock.now() + RESUME_DELAY_SECONDS * 1000 + 1_000);
		await waitFor(async () => {
			await clock.tick(1_000);
			return (await readTaskRun(database, download))?.status === "SUCCESS" ? true : undefined;
		}, "the resumed download");
		expect(await readTaskRun(database, download)).toMatchObject({ result: "resumed download", interruptions: 1 });
		expect((await readJobs(database, DOWNLOAD_TASK)).map((job) => job.state)).toEqual(["failed", "completed"]);
		expect((await readTaskRun(database, backup))?.status).toBe("FAILURE");

		// A is gone from pg-boss's registry of live instances.
		const instances = await boss.getInstances();
		expect(instances.find((instance) => instance.pid === workerA.pid)?.live).toBe(false);
		ownRelease.open();
		await waitForStatus(database, own, "SUCCESS");
	}, 60_000);

	it("fails a download at its sixth interruption; it needs an explicit new start", async () => {
		const download = await queue.enqueue(DOWNLOAD_TASK, {});
		await database.rows(sql`UPDATE task_run SET interruptions = 5, status = 'STARTED' WHERE task_id = ${download}`);
		// A worker that took the job and was lost: fetched, then never heard from again.
		const lost = createBoss({ settings }, { role: "web" });
		await lost.start();
		expect(await lost.fetch(DOWNLOAD_TASK)).toHaveLength(1);
		await lost.stop({ graceful: false });

		await clock.setTime((await heartbeatOf(database, DOWNLOAD_TASK)) + 120_001);
		const recovered = await recoverStalledJobs(transactor(database, clock), boss, { queues: QUEUES, ownJobIds: [] });
		expect(recovered).toMatchObject([{ taskId: download, resumed: false, interruptions: 6, action: "failed" }]);
		expect(await readTaskRun(database, download)).toMatchObject({
			status: "FAILURE",
			result: "Worker interrupted 6 times; explicit retry required",
			interruptions: 6,
		});
		expect(await readJobs(database, DOWNLOAD_TASK)).toMatchObject([{ state: "failed" }]);
	}, 30_000);

	it("does not declare a worker lost whose event loop stalls for 60 seconds", async () => {
		const download = await queue.enqueue(DOWNLOAD_TASK, {});
		const workerA = startWorkerProcess(postgresUrl ?? "");
		children.push(workerA);
		await waitForStatus(database, download, "STARTED");
		// The process keeps running but its event loop stands still: no heartbeat for one 30-second interval plus
		// a 60-second stall.
		workerA.kill("SIGSTOP");
		await clock.setTime((await heartbeatOf(database, DOWNLOAD_TASK)) + 90_000);
		expect(await recoverStalledJobs(transactor(database, clock), boss, { queues: QUEUES, ownJobIds: [] })).toEqual([]);
		workerA.kill("SIGCONT");

		// A still owns its download: it notices the stop at its next checkpoint and finishes the job itself.
		await queue.requestStop(download);
		await waitFor(async () => {
			const row = await readTaskRun(database, download);
			return row?.result === "Task stopped" ? row : undefined;
		}, "worker A to end its download");
		expect(await readTaskRun(database, download)).toMatchObject({ status: "REVOKED", interruptions: 0 });
		await waitFor(
			async () => ((await readJobs(database, DOWNLOAD_TASK))[0]?.state === "completed" ? true : undefined),
			"worker A to complete the job",
		);
	}, 60_000);

	it("fences a paused worker that returns after another worker took its run over", async () => {
		const download = await queue.enqueue(DOWNLOAD_TASK, { finishAfterMs: 3_000 });
		const workerA = startWorkerProcess(postgresUrl ?? "");
		children.push(workerA);
		await waitForStatus(database, download, "STARTED");
		const began = Date.now();
		await pauseOutsideTransaction(workerA, database, DOWNLOAD_TASK);
		const lastBeat = await heartbeatOf(database, DOWNLOAD_TASK);

		const resumedRelease = gate();
		worker = await startWorker({
			database,
			boss,
			clock,
			pollingIntervalSeconds: 1,
			log: () => {},
			jobs: registry([
				testJob(DOWNLOAD_TASK, async (_data, context) => {
					await context.progress(["worker B"]);
					await resumedRelease.promise;
					return "resumed download";
				}),
			]),
		});
		await clock.setTime(lastBeat + 120_001);
		const recovered = await worker.recover();
		expect(recovered).toMatchObject([{ taskId: download, action: "resumed", interruptions: 1 }]);
		await clock.setTime(clock.now() + RESUME_DELAY_SECONDS * 1000 + 1_000);
		await waitFor(async () => {
			await clock.tick(1_000);
			const row = await readTaskRun(database, download);
			return row?.status === "STARTED" && JSON.stringify(row.progress).includes("worker B") ? true : undefined;
		}, "worker B to run the resumed download");

		// A comes back after its handler's time is up: its progress and its outcome must not reach B's run.
		await sleep(Math.max(0, 3_500 - (Date.now() - began)));
		workerA.kill("SIGCONT");
		await waitFor(
			async () => (workerA.output().includes("lost its claim") ? true : undefined),
			"worker A to find its claim gone",
		);
		const row = await readTaskRun(database, download);
		expect(row).toMatchObject({ status: "STARTED", result: null, interruptions: 1 });
		expect(row?.progress).toMatchObject({ messages: ["worker B"] });
		const [lostJob, resumedJob] = await readJobs(database, DOWNLOAD_TASK);
		expect(lostJob).toMatchObject({ id: download, state: "failed" });
		expect(resumedJob?.state).toBe("active");
		expect(worker.held()).toEqual([resumedJob?.id]);

		resumedRelease.open();
		expect(await waitForStatus(database, download, "SUCCESS")).toMatchObject({ result: "resumed download" });
	}, 60_000);

	it("keeps a stop written before the worker was lost, and does not run the download again", async () => {
		const download = await queue.enqueue(DOWNLOAD_TASK, { hangWhenStopped: true });
		const workerA = startWorkerProcess(postgresUrl ?? "");
		children.push(workerA);
		await waitForStatus(database, download, "STARTED");
		await queue.requestStop(download);
		await waitForStatus(database, download, "REVOKED");
		// Lost after the stop was written, before the job was settled.
		await kill(workerA, "SIGKILL");

		await clock.setTime((await heartbeatOf(database, DOWNLOAD_TASK)) + 120_001);
		const recovered = await recoverStalledJobs(transactor(database, clock), boss, { queues: QUEUES, ownJobIds: [] });
		expect(recovered).toMatchObject([{ taskId: download, action: "settled", interruptions: 0 }]);
		expect(await readTaskRun(database, download)).toMatchObject({ status: "REVOKED", interruptions: 0 });
		expect(await readJobs(database, DOWNLOAD_TASK)).toMatchObject([{ id: download, state: "completed" }]);
	}, 30_000);

	it("keeps a success written before the worker was lost and returns unstarted claims without a charge", async () => {
		const done = await queue.enqueue("run_backup", {});
		const unstarted = await queue.enqueue(DOWNLOAD_TASK, {});
		const lost = createBoss({ settings }, { role: "web" });
		await lost.start();
		expect(await lost.fetch("run_backup")).toHaveLength(1);
		expect(await lost.fetch(DOWNLOAD_TASK)).toHaveLength(1);
		await lost.stop({ graceful: false });
		// The backup's outcome committed; the download's start never did.
		await database.rows(sql`UPDATE task_run SET status = 'SUCCESS', result = 'backup done' WHERE task_id = ${done}`);

		const lastBeat = Math.max(await heartbeatOf(database, "run_backup"), await heartbeatOf(database, DOWNLOAD_TASK));
		await clock.setTime(lastBeat + 120_001);
		const recovered = await recoverStalledJobs(transactor(database, clock), boss, { queues: QUEUES, ownJobIds: [] });
		expect(recovered).toMatchObject([
			{ taskId: unstarted, action: "requeued", interruptions: 0 },
			{ taskId: done, action: "settled" },
		]);
		expect(await readTaskRun(database, done)).toMatchObject({ status: "SUCCESS", result: "backup done" });
		expect((await readJobs(database, "run_backup")).map((job) => job.state)).toEqual(["completed"]);
		expect(await readTaskRun(database, unstarted)).toMatchObject({ status: "PENDING", interruptions: 0 });
		expect((await readJobs(database, DOWNLOAD_TASK)).map((job) => job.state)).toEqual(["failed", "created"]);
	}, 30_000);

	it("leaves a job queued when shutdown starts during a fetch", async () => {
		const fetching = gate();
		const resume = gate();
		const fetch = boss.fetch.bind(boss);
		const spy = vi.spyOn(boss, "fetch").mockImplementationOnce(async (name, options) => {
			fetching.open();
			await resume.promise;
			return fetch(name, options);
		});
		try {
			worker = await startWorker({
				database,
				boss,
				clock,
				jobs: registry([testJob("extract_download", async () => null)]),
			});
			await fetching.promise;
			const stopped = worker.stop();
			const id = await queue.enqueue("extract_download", {});
			await clock.tick(30_000);
			resume.open();
			await stopped;
			expect((await readJobs(database, "extract_download")).map((job) => job.state)).toEqual(["created"]);
			expect((await readTaskRun(database, id))?.status).toBe("PENDING");
		} finally {
			resume.open();
			spy.mockRestore();
		}
	});

	it("keeps the heartbeat of a draining worker until its runs end, and takes no new job", async () => {
		const bossA = createBoss({ settings }, { role: "worker", clock });
		await bossA.start();
		const release = gate();
		const workerA = await startWorker({
			database,
			boss: bossA,
			clock,
			pollingIntervalSeconds: 1,
			log: () => {},
			jobs: registry([
				testJob("run_backup", async () => {
					await release.promise;
					return "backup done";
				}),
				testJob("extract_download", async () => null),
			]),
		});
		try {
			const backup = await queue.enqueue("run_backup", {});
			await waitFor(async () => {
				await clock.tick(1_000);
				return (await readTaskRun(database, backup))?.status === "STARTED" ? true : undefined;
			}, "worker A to start the backup");

			// SIGTERM: A drains while the backup runs on for far longer than the 120 seconds.
			let drained = false;
			const stopping = workerA.stop().then(() => {
				drained = true;
			});
			const extract = await queue.enqueue("extract_download", {});
			for (let step = 0; step < 6; step++) await clock.tick(30_000);
			await waitFor(
				async () => ((await heartbeatOf(database, "run_backup")) >= clock.now() - 30_000 ? true : undefined),
				"worker A's heartbeat",
			);
			expect(await recoverStalledJobs(transactor(database, clock), boss, { queues: QUEUES, ownJobIds: [] })).toEqual(
				[],
			);
			expect(drained).toBe(false);
			expect((await readJobs(database, "extract_download")).map((job) => job.state)).toEqual(["created"]);
			expect((await readTaskRun(database, extract))?.status).toBe("PENDING");

			release.open();
			await stopping;
			expect(await readTaskRun(database, backup)).toMatchObject({ status: "SUCCESS", result: "backup done" });
			expect((await readJobs(database, "extract_download")).map((job) => job.state)).toEqual(["created"]);
		} finally {
			release.open();
			await workerA.stop();
			await bossA.stop({ graceful: false });
		}
	}, 60_000);
});
