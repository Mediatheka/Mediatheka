import { type ChildProcess, spawn } from "node:child_process";
import { once } from "node:events";
import { fileURLToPath } from "node:url";
import { sql } from "drizzle-orm";
import { type PgBoss, TestClock } from "pg-boss";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { connectPostgres, type Database, type PostgresSettings } from "../db/client.ts";
import { migrateAtStartup } from "../db/startup.ts";
import { holdTestDatabase, postgresSettingsFromUrl, resetDatabase } from "../db/testing.ts";
import { createBoss, ensureQueues } from "./boss.ts";
import { DOWNLOAD_TASK, type TaskName } from "./catalog.ts";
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

function startWorkerProcess(url: string): ChildProcess {
	// A minimal environment: the database URL and the PATH the runtime may need.
	return spawn(process.execPath, [WORKER], {
		env: { PATH: process.env.PATH ?? "", SERVER_TEST_POSTGRES_URL: url },
		stdio: ["ignore", "ignore", "inherit"],
	});
}

async function kill(child: ChildProcess, signal: NodeJS.Signals): Promise<void> {
	if (child.exitCode !== null || child.signalCode !== null) return;
	const exited = once(child, "exit");
	child.kill(signal);
	await exited;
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
			recovered.map(({ name, taskId, resumed, interruptions }) => ({ name, taskId, resumed, interruptions })),
		).toEqual([
			{ name: DOWNLOAD_TASK, taskId: download, resumed: true, interruptions: 1 },
			{ name: "run_backup", taskId: backup, resumed: false, interruptions: 0 },
		]);
		expect(await readTaskRun(database, download)).toMatchObject({ status: "RETRY", interruptions: 1 });
		expect(await readJobs(database, DOWNLOAD_TASK)).toMatchObject([
			{ state: "retry", retry_count: 0, started_on: null },
		]);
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
		expect(await readJobs(database, DOWNLOAD_TASK)).toMatchObject([{ state: "completed", retry_count: 0 }]);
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
		const recovered = await recoverStalledJobs(boss.getDb(), { queues: QUEUES, ownJobIds: [] });
		expect(recovered).toMatchObject([{ taskId: download, resumed: false, interruptions: 6 }]);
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
		expect(await recoverStalledJobs(boss.getDb(), { queues: QUEUES, ownJobIds: [] })).toEqual([]);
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
});
