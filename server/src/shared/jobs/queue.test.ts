import { setTimeout as sleep } from "node:timers/promises";
import { sql } from "drizzle-orm";
import { fromPglite, type PgBoss } from "pg-boss";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { connectPostgres, type Database } from "../db/client.ts";
import { createPgliteDatabase } from "../db/pglite.ts";
import { migrateAtStartup } from "../db/startup.ts";
import { holdTestDatabase, postgresSettingsFromUrl, resetDatabase } from "../db/testing.ts";
import { type BossConnection, createBoss, ensureQueues } from "./boss.ts";
import { DOWNLOAD_TASK } from "./catalog.ts";
import { defineJob, type JobDefinition } from "./job.ts";
import { createTaskQueue, registry, type TaskQueue } from "./queue.ts";
import { gate, readJobs, readTaskRun, testJob, waitFor, waitForStatus } from "./testing.ts";
import { enqueueTranslatedJobs } from "./translated.ts";
import { startWorker, type Worker } from "./worker.ts";

// Queue wiring on one pg-boss instance: on PGlite in every run and on PostgreSQL 18 as the restricted role when
// SERVER_TEST_POSTGRES_URL is set (CI).

const postgresUrl = process.env.SERVER_TEST_POSTGRES_URL;
if (process.env.CI && !postgresUrl) throw new Error("SERVER_TEST_POSTGRES_URL must be set in CI");
// The returned release runs once the file's tests are done.
// Waiting for the other files may take minutes.
beforeAll(
	async () => (postgresUrl ? await holdTestDatabase(postgresSettingsFromUrl(postgresUrl)) : undefined),
	600_000,
);

type Backend = { name: string; open(): Promise<{ database: Database; connection: BossConnection }> };

const backends: Backend[] = [
	{
		name: "PGlite",
		async open() {
			const database = await createPgliteDatabase();
			await migrateAtStartup(database);
			return { database, connection: { db: fromPglite(database.client), backend: "pglite" } };
		},
	},
];
if (postgresUrl) {
	backends.push({
		name: "PostgreSQL",
		async open() {
			const settings = postgresSettingsFromUrl(postgresUrl);
			const database = connectPostgres(settings);
			await resetDatabase(database);
			await migrateAtStartup(database);
			return { database, connection: { settings } };
		},
	});
}

describe.each(backends)("the job queue on $name", (backend) => {
	let database: Database;
	let boss: PgBoss;
	let worker: Worker | undefined;
	let queue: TaskQueue;
	let connection: BossConnection;

	async function begin(jobs: readonly JobDefinition[], { work = true, concurrency = 4 } = {}) {
		const registered = registry(jobs);
		boss = createBoss(connection, { role: "worker" });
		await boss.start();
		// As both roles do at startup; the worker does it again in startWorker.
		await ensureQueues(boss, registered.keys());
		queue = createTaskQueue({ database, boss, jobs: registered });
		if (work) {
			worker = await startWorker({
				database,
				boss,
				jobs: registered,
				concurrency,
				pollingIntervalSeconds: 0.5,
				log: () => {},
			});
		}
		return registered;
	}

	beforeEach(async () => {
		({ database, connection } = await backend.open());
		worker = undefined;
	});

	afterEach(async () => {
		await worker?.stop();
		await boss?.stop({ graceful: false });
		await database.close();
	});

	it("works a started task and records its result", async () => {
		await begin([testJob("run_backup", async () => "backup done")]);
		const taskId = await queue.enqueue("run_backup", {});
		const row = await waitForStatus(database, taskId, "SUCCESS");
		expect(row.result).toBe("backup done");
		const [job] = await readJobs(database, "run_backup");
		expect(job).toMatchObject({ id: taskId, state: "completed", data: { task_id: taskId, data: {} } });
	});

	it("refuses data that does not match the job's schema before anything is queued", async () => {
		await begin([defineJob("restore_backup", z.object({ filename: z.string() }), async () => null)], { work: false });
		await expect(queue.enqueue("restore_backup", {})).rejects.toThrow(/filename/);
		expect(await database.rows(sql`SELECT * FROM task_run`)).toEqual([]);
		expect(await readJobs(database, "restore_backup")).toEqual([]);
	});

	it("runs one exclusive task at a time; a second start waits until the first ends", async () => {
		const gates = [gate(), gate()];
		let running = 0;
		let most = 0;
		let calls = 0;
		await begin([
			testJob("run_backup", async () => {
				const mine = gates[calls++];
				running++;
				most = Math.max(most, running);
				await mine?.promise;
				running--;
				return "done";
			}),
		]);
		const first = await queue.enqueue("run_backup", {});
		await waitForStatus(database, first, "STARTED");
		const second = await queue.enqueue("run_backup", {});
		// Several polling intervals: the second run stays queued while the first works.
		await sleep(2_000);
		expect((await readTaskRun(database, second))?.status).toBe("PENDING");
		expect((await readJobs(database, "run_backup")).map((job) => job.state)).toEqual(["active", "created"]);
		gates[0]?.open();
		await waitForStatus(database, first, "SUCCESS");
		await waitForStatus(database, second, "STARTED");
		gates[1]?.open();
		await waitForStatus(database, second, "SUCCESS");
		expect(most).toBe(1);
	});

	it("stops a running task at its next checkpoint", async () => {
		let checks = 0;
		await begin([
			testJob(DOWNLOAD_TASK, async (_data, context) => {
				while (!(await context.checkpoint())) {
					checks++;
					await sleep(20);
				}
				return "downloaded 0 video(s).";
			}),
		]);
		const taskId = await queue.enqueue(DOWNLOAD_TASK, {});
		await waitFor(async () => (checks > 0 ? true : undefined), "the first checkpoint");
		await queue.requestStop(taskId);
		const row = await waitFor(async () => {
			const found = await readTaskRun(database, taskId);
			return found?.result === "Task stopped" ? found : undefined;
		}, "the stopped run");
		expect(row).toMatchObject({ status: "REVOKED", command: "STOP" });
		await waitFor(
			async () => ((await readJobs(database, DOWNLOAD_TASK))[0]?.state === "completed" ? true : undefined),
			"the job to complete",
		);
	});

	it("revokes a queued task that was stopped before it started", async () => {
		const release = gate();
		await begin([
			testJob("run_backup", async () => {
				await release.promise;
				return null;
			}),
		]);
		const first = await queue.enqueue("run_backup", {});
		await waitForStatus(database, first, "STARTED");
		const second = await queue.enqueue("run_backup", {});
		await queue.requestStop(second);
		release.open();
		const row = await waitForStatus(database, second, "REVOKED");
		expect(row.result).toBe("Task stopped before execution");
	});

	it("claims a job only once a slot is free, so a claimed job is always a started one", async () => {
		const release = gate();
		await begin(
			[
				testJob("run_backup", async () => {
					await release.promise;
					return "backup done";
				}),
				testJob("extract_download", async () => "extracted"),
			],
			{ concurrency: 1 },
		);
		const first = await queue.enqueue("run_backup", {});
		await waitForStatus(database, first, "STARTED");
		const second = await queue.enqueue("extract_download", {});
		// Several polling intervals: the only slot is taken, so the second job stays in the queue.
		await sleep(2_000);
		expect((await readJobs(database, "extract_download")).map((job) => job.state)).toEqual(["created"]);
		expect((await readTaskRun(database, second))?.status).toBe("PENDING");
		release.open();
		await waitForStatus(database, first, "SUCCESS");
		expect((await waitForStatus(database, second, "SUCCESS")).result).toBe("extracted");
	});

	it("revokes a task stopped while every slot was taken, without running it", async () => {
		const release = gate();
		let extracted = false;
		await begin(
			[
				testJob("run_backup", async () => {
					await release.promise;
					return "backup done";
				}),
				testJob("extract_download", async () => {
					extracted = true;
					return null;
				}),
			],
			{ concurrency: 1 },
		);
		const first = await queue.enqueue("run_backup", {});
		await waitForStatus(database, first, "STARTED");
		const second = await queue.enqueue("extract_download", {});
		await sleep(1_500);
		await queue.requestStop(second);
		release.open();
		const row = await waitForStatus(database, second, "REVOKED");
		expect(row.result).toBe("Task stopped before execution");
		expect(extracted).toBe(false);
		expect((await readJobs(database, "extract_download")).map((job) => job.state)).toEqual(["completed"]);
	});

	it("keeps a queued job until a worker takes it, past pg-boss's 14-day retention", async () => {
		await begin([testJob("run_backup", async () => null)], { work: false });
		const taskId = await queue.enqueue("run_backup", {});
		const [job] = await database.rows(sql`
			SELECT keep_until > now() + interval '60 years' AS kept FROM pgboss.job WHERE id = ${taskId}::uuid
		`);
		expect(job?.kept).toBe(true);
	});

	it("queues outstanding cutover jobs exactly once, keyed by their task ID", async () => {
		const jobs = await begin(
			[
				defineJob(
					DOWNLOAD_TASK,
					z.object({ auto_only: z.boolean().optional() }),
					async (data) => JSON.stringify(data),
					{
						positional: ["auto_only"],
					},
				),
				defineJob("restore_backup", z.object({ filename: z.string() }), async () => null, { positional: ["filename"] }),
				defineJob("check_reindex", z.object({ count: z.number(), note: z.string() }), async () => null, {
					positional: ["count"],
				}),
			],
			{ work: false },
		);
		const payload = (value: object) => JSON.stringify(value);
		// 9007199254740993 is not a JavaScript number: the job must carry the payload's jsonb as it is.
		await database.rows(sql`
			INSERT INTO task_run (task_id, name, status, interruptions, payload) VALUES
				('42', 'download_pending', 'PENDING', 1, ${payload({ task_name: "download_pending", args: [true], kwargs: {} })}::jsonb),
				('43', 'restore_backup', 'PENDING', 0, ${payload({ task_name: "restore_backup", args: [], kwargs: {} })}::jsonb),
				('44', 'check_reindex', 'PENDING', 0,
					'{"task_name": "check_reindex", "args": [9007199254740993], "kwargs": {"note": "n"}}'::jsonb),
				('45', 'download_pending', 'STARTED', 0, ${payload({ task_name: "download_pending", args: [], kwargs: {} })}::jsonb)
		`);
		const reports = await Promise.all([
			enqueueTranslatedJobs({ database, boss, jobs }),
			enqueueTranslatedJobs({ database, boss, jobs }),
		]);
		expect(reports.flatMap((report) => report.queued).sort()).toEqual(["42", "44"]);
		expect(reports.flatMap((report) => report.failed)).toEqual(["43"]);
		expect(await enqueueTranslatedJobs({ database, boss, jobs })).toEqual({ queued: [], failed: [] });

		const queued = await readJobs(database, DOWNLOAD_TASK);
		expect(queued).toHaveLength(1);
		expect(queued[0]?.data).toEqual({ task_id: "42", data: { auto_only: true } });
		expect(await readTaskRun(database, "42")).toMatchObject({ status: "PENDING", payload: null, interruptions: 1 });
		const refused = await readTaskRun(database, "43");
		expect(refused).toMatchObject({ status: "FAILURE", payload: null });
		expect(refused?.result).toMatch(/^Outstanding job could not be queued: .*filename/s);
		const [exact] = await database.rows(sql`
			SELECT data::text AS data FROM pgboss.job WHERE name = 'check_reindex'
		`);
		expect(exact?.data).toBe('{"data": {"note": "n", "count": 9007199254740993}, "task_id": "44"}');
		// Only PENDING runs are replayed; a payload on another run stays as it is.
		expect(await readTaskRun(database, "45")).toMatchObject({ status: "STARTED", payload: { args: [] } });

		worker = await startWorker({ database, boss, jobs, pollingIntervalSeconds: 0.5, log: () => {} });
		const done = await waitForStatus(database, "42", "SUCCESS");
		expect(done.result).toBe(JSON.stringify({ auto_only: true }));
		expect(await readJobs(database, DOWNLOAD_TASK)).toHaveLength(1);
	});

	it.runIf(backend.name === "PostgreSQL")(
		"waits for an outstanding job another worker holds, and queues it when that worker is lost",
		async () => {
			const jobs = await begin(
				[
					defineJob("restore_backup", z.object({ filename: z.string() }), async () => null, {
						positional: ["filename"],
					}),
				],
				{ work: false },
			);
			await database.rows(sql`
				INSERT INTO task_run (task_id, name, status, interruptions, payload) VALUES ('46', 'restore_backup', 'PENDING', 0,
					'{"task_name": "restore_backup", "args": ["a.zip"], "kwargs": {}}'::jsonb)
			`);
			const locked = gate();
			const lost = gate();
			// Worker A locked the last payload and is lost before its commit.
			const holder = database
				.transaction(async (tx) => {
					await tx.rows(sql`SELECT 1 FROM task_run WHERE task_id = '46' FOR UPDATE`);
					locked.open();
					await lost.promise;
					throw new Error("worker A lost");
				})
				.catch(() => {});
			await locked.promise;
			let finished = false;
			const report = enqueueTranslatedJobs({ database, boss, jobs }).then((value) => {
				finished = true;
				return value;
			});
			await sleep(500);
			expect(finished).toBe(false);
			lost.open();
			await holder;
			expect(await report).toEqual({ queued: ["46"], failed: [] });
			expect(await readJobs(database, "restore_backup")).toMatchObject([
				{ data: { task_id: "46", data: { filename: "a.zip" } } },
			]);
		},
	);
});
