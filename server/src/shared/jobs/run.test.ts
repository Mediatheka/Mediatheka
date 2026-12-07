import { sql } from "drizzle-orm";
import { fromPglite, type PgBoss } from "pg-boss";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { z } from "zod";
import type { PgliteDatabase } from "../db/pglite.ts";
import { createPgliteDatabase } from "../db/pglite.ts";
import { migrateAtStartup } from "../db/startup.ts";
import { listMessages } from "../runtime/messages.ts";
import { createBoss, ensureQueues } from "./boss.ts";
import { DOWNLOAD_TASK, TASK_NAMES, type TaskName } from "./catalog.ts";
import { type Transact, transactor } from "./claim.ts";
import { defineJob, type JobDefinition, NotPortedError, notPortedYet, RetryJob } from "./job.ts";
import { registry, sendJob } from "./queue.ts";
import { finishDelivery, startNext } from "./run.ts";
import { readJobs, readTaskRun, testJob } from "./testing.ts";
import { translateArguments } from "./translated.ts";

// The task_run lifecycle of one delivery on PGlite, with pg-boss's own PGlite backend.

let database: PgliteDatabase;
let boss: PgBoss;
let transact: Transact;

beforeEach(async () => {
	database = await createPgliteDatabase();
	await migrateAtStartup(database);
	boss = createBoss({ db: fromPglite(database.client), backend: "pglite" }, { role: "web" });
	await boss.start();
	await ensureQueues(boss, TASK_NAMES);
	transact = transactor(database);
});

afterEach(async () => {
	await boss.stop({ graceful: false });
	await database.close();
});

/** A queued run with its task_run row, as enqueue leaves it; without a row when row is false. */
async function pending(taskId: string, name: TaskName = "run_backup", { data = {}, row = true } = {}) {
	await database.transaction(async (tx) => {
		if (row) {
			await tx.rows(
				sql`INSERT INTO task_run (task_id, name, status, interruptions) VALUES (${taskId}, ${name}, 'PENDING', 0)`,
			);
		}
		await sendJob(boss, tx, name, { task_id: taskId, data });
	});
}

/** Claims the next job of the definition's queue and runs it to its end, as the worker does. */
async function runNext(job: JobDefinition) {
	const started = await startNext(transact, boss, registry([job]), job.name);
	if (started?.delivery) await finishDelivery(transact, boss, started.definition, started.delivery);
	return started;
}

async function jobStates(name: TaskName) {
	return (await readJobs(database, name)).map((job) => job.state);
}

describe("a run", () => {
	it("goes from PENDING through STARTED to SUCCESS with the handler's result", async () => {
		await pending("t1");
		let seen: string | undefined;
		const job = testJob("run_backup", async () => {
			seen = (await readTaskRun(database, "t1"))?.status;
			return "backup done";
		});
		await runNext(job);
		expect(seen).toBe("STARTED");
		const row = await readTaskRun(database, "t1");
		expect(row).toMatchObject({ status: "SUCCESS", result: "backup done", traceback: null });
		expect(row?.date_done).not.toBeNull();
		expect(await jobStates("run_backup")).toEqual(["completed"]);
	});

	it("records a failure with its message and stack, and is not retried", async () => {
		await pending("t2", DOWNLOAD_TASK);
		const job = testJob(DOWNLOAD_TASK, async () => {
			throw new Error("disk full");
		});
		await runNext(job);
		const row = await readTaskRun(database, "t2");
		expect(row).toMatchObject({ status: "FAILURE", result: "disk full" });
		expect(row?.traceback).toContain("Error: disk full");
		expect(await jobStates(DOWNLOAD_TASK)).toEqual(["failed"]);
	});

	it("fails clearly for a task whose body is not ported yet", async () => {
		await pending("t3", "thumbnail_check");
		await runNext(defineJob("thumbnail_check", z.object({}), notPortedYet("thumbnail_check")));
		expect(await readTaskRun(database, "t3")).toMatchObject({
			status: "FAILURE",
			result: new NotPortedError("thumbnail_check").message,
		});
		expect(new NotPortedError("thumbnail_check").message).toBe(
			"task thumbnail_check is not ported to the new server yet",
		);
	});

	it("is revoked before it starts when a stop came first", async () => {
		await pending("t4");
		await database.rows(sql`UPDATE task_run SET command = 'STOP' WHERE task_id = 't4'`);
		let called = false;
		const job = testJob("run_backup", async () => {
			called = true;
			return null;
		});
		expect((await runNext(job))?.delivery).toBeUndefined();
		expect(called).toBe(false);
		expect(await readTaskRun(database, "t4")).toMatchObject({
			status: "REVOKED",
			result: "Task stopped before execution",
		});
		expect(await jobStates("run_backup")).toEqual(["completed"]);
	});

	it("never runs again a run that already ended", async () => {
		await pending("t4b");
		await database.rows(sql`UPDATE task_run SET status = 'SUCCESS', result = 'done' WHERE task_id = 't4b'`);
		let called = false;
		await runNext(
			testJob("run_backup", async () => {
				called = true;
				return null;
			}),
		);
		expect(called).toBe(false);
		expect(await readTaskRun(database, "t4b")).toMatchObject({ status: "SUCCESS", result: "done" });
		expect(await jobStates("run_backup")).toEqual(["completed"]);
	});

	it("stops cooperatively at its next checkpoint and reports it", async () => {
		await pending("t5", DOWNLOAD_TASK);
		const checkpoints: boolean[] = [];
		const job = testJob(DOWNLOAD_TASK, async (_data, context) => {
			checkpoints.push(await context.checkpoint());
			// The API's stop: TaskCommand.stop writes the command while the run works.
			await database.rows(sql`UPDATE task_run SET command = 'STOP' WHERE task_id = 't5'`);
			checkpoints.push(await context.checkpoint());
			// The stop is visible at once, before the handler returns.
			expect((await readTaskRun(database, "t5"))?.status).toBe("REVOKED");
			checkpoints.push(await context.checkpoint());
			return "downloaded 1 video(s).";
		});
		await runNext(job);
		expect(checkpoints).toEqual([false, true, true]);
		expect(await readTaskRun(database, "t5")).toMatchObject({ status: "REVOKED", result: "Task stopped" });
		expect(await jobStates(DOWNLOAD_TASK)).toEqual(["completed"]);
	});

	it("ends as stopped when the handler fails after a stop", async () => {
		await pending("t6", DOWNLOAD_TASK);
		const job = testJob(DOWNLOAD_TASK, async () => {
			await database.rows(sql`UPDATE task_run SET command = 'STOP' WHERE task_id = 't6'`);
			throw new Error("aborted download");
		});
		await runNext(job);
		expect(await readTaskRun(database, "t6")).toMatchObject({ status: "REVOKED", result: "Task stopped" });
	});

	it("asks for a retry while attempts remain, each in a new job, and fails after the last", async () => {
		await pending("t7", DOWNLOAD_TASK, { data: { big: 1 } });
		const attempts: number[] = [];
		const job = testJob(DOWNLOAD_TASK, async (_data, context) => {
			attempts.push(context.retryCount);
			throw new RetryJob("Videos failed; retrying job.");
		});
		await runNext(job);
		expect((await readTaskRun(database, "t7"))?.status).toBe("RETRY");
		// The next attempt waits 60 seconds.
		expect(await runNext(job)).toBeUndefined();
		for (const _ of [1, 2]) {
			await database.rows(sql`UPDATE pgboss.job SET start_after = now() - interval '1 second' WHERE state = 'created'`);
			await runNext(job);
		}
		expect(attempts).toEqual([0, 1, 2]);
		expect(await readTaskRun(database, "t7")).toMatchObject({ status: "FAILURE", result: "Retry limit reached" });
		const jobs = await readJobs(database, DOWNLOAD_TASK);
		expect(jobs.map((row) => row.state)).toEqual(["failed", "failed", "failed"]);
		expect(new Set(jobs.map((row) => row.id)).size).toBe(3);
		expect(jobs.map((row) => row.data)).toEqual(
			[0, 1, 2].map((attempt) => ({ task_id: "t7", data: { big: 1 }, ...(attempt ? { attempt } : {}) })),
		);
	});

	it("fails without running when its data does not match the job's schema", async () => {
		await pending("t8", "restore_backup");
		let called = false;
		const job = defineJob("restore_backup", z.object({ filename: z.string() }), async () => {
			called = true;
			return null;
		});
		await runNext(job);
		expect(called).toBe(false);
		expect((await readTaskRun(database, "t8"))?.result).toMatch(/^Invalid task data: .*filename/s);
		expect(await jobStates("restore_backup")).toEqual(["failed"]);
	});

	it("creates the row of a run that has none, like get_or_create", async () => {
		await pending("t9", "run_backup", { row: false });
		await runNext(testJob("run_backup", async () => "ok"));
		expect(await readTaskRun(database, "t9")).toMatchObject({
			name: "run_backup",
			status: "SUCCESS",
			interruptions: 0,
		});
	});

	it("writes nothing once another worker took its claim over", async () => {
		await pending("t10", DOWNLOAD_TASK);
		const seen: boolean[] = [];
		const job = testJob(DOWNLOAD_TASK, async (_data, context) => {
			// Recovery ended this claim and the run went on elsewhere, with its own claim and outcome.
			await database.rows(sql`UPDATE pgboss.job SET state = 'failed' WHERE state = 'active'`);
			await database.rows(
				sql`UPDATE task_run SET status = 'STARTED', command = 'STOP', progress = '{"by":"B"}' WHERE task_id = 't10'`,
			);
			await context.progress(["worker A"]);
			seen.push(await context.checkpoint());
			return "downloaded by A";
		});
		await runNext(job);
		expect(seen).toEqual([true]);
		expect(await readTaskRun(database, "t10")).toMatchObject({
			status: "STARTED",
			result: null,
			progress: { by: "B" },
		});
		expect(await listMessages(database, "message:")).toEqual([]);
	});
});

describe("progress", () => {
	it("is stored on the run and as a notification that expires after 60 seconds", async () => {
		const taskId = "0b2c9a1e-1111-4222-8333-444455556666";
		await pending(taskId, DOWNLOAD_TASK);
		const job = testJob(DOWNLOAD_TASK, async (_data, context) => {
			await context.progress(["Downloading 1/3", "Some Title"], { progress: 0.33, youtubeId: "dQw4w9WgXcQ" });
			return null;
		});
		await runNext(job);
		const expected = {
			title: "Downloading",
			group: "download:run",
			api_start: true,
			api_stop: true,
			level: "info",
			id: taskId,
			command: null,
			messages: ["Downloading 1/3", "Some Title"],
			progress: 0.33,
			youtube_id: "dQw4w9WgXcQ",
		};
		expect((await readTaskRun(database, taskId))?.progress).toEqual(expected);
		expect(await listMessages(database, "message:")).toEqual([expected]);
		const [row] = await database.rows(sql`
			SELECT key, extract(epoch FROM expires_at - now()) AS seconds FROM runtime_value
		`);
		expect(row?.key).toBe("message:download:run:0b2c9a1e");
		expect(Number(row?.seconds)).toBeGreaterThan(55);
		expect(Number(row?.seconds)).toBeLessThanOrEqual(60);
	});
});

describe("translated Procrastinate arguments", () => {
	it("names positional arguments and keeps keyword arguments", () => {
		expect(translateArguments(["youtube_ids", "auto_start"], { args: ["abc"], kwargs: { status: "ignore" } })).toEqual({
			youtube_ids: "abc",
			status: "ignore",
		});
		expect(translateArguments(["auto_only"], { args: [], kwargs: { auto_only: true } })).toEqual({ auto_only: true });
	});

	it("refuses more positional arguments than the task takes, or one given twice", () => {
		expect(translateArguments([], { args: [1], kwargs: {} })).toBe("1 positional arguments, expected at most 0");
		expect(translateArguments(["filename"], { args: ["a"], kwargs: { filename: "b" } })).toBe(
			"argument filename given twice",
		);
	});
});
