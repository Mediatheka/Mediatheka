import { sql } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import { z } from "zod";
import type { Database } from "../db/client.ts";
import { createPgliteDatabase } from "../db/pglite.ts";
import { migrateAtStartup } from "../db/startup.ts";
import { listMessages } from "../runtime/messages.ts";
import { DOWNLOAD_TASK } from "./catalog.ts";
import { defineJob, NotPortedError, notPortedYet, RetryJob } from "./job.ts";
import { type Delivery, runDelivery } from "./run.ts";
import { readTaskRun, testJob } from "./testing.ts";
import { translateArguments } from "./translated.ts";

// The task_run lifecycle of a run as a plain function on PGlite, without pg-boss.

let database: Database;

beforeEach(async () => {
	database = await createPgliteDatabase();
	await migrateAtStartup(database);
});

async function pending(taskId: string, name = "run_backup") {
	await database.rows(
		sql`INSERT INTO task_run (task_id, name, status, interruptions) VALUES (${taskId}, ${name}, 'PENDING', 0)`,
	);
}

function delivery(taskId: string, overrides: Partial<Delivery> = {}): Delivery {
	return { name: "run_backup", taskId, data: {}, retryCount: 0, retryLimit: 0, ...overrides };
}

describe("a run", () => {
	it("goes from PENDING through STARTED to SUCCESS with the handler's result", async () => {
		await pending("t1");
		let seen: string | undefined;
		const job = testJob("run_backup", async () => {
			seen = (await readTaskRun(database, "t1"))?.status;
			return "backup done";
		});
		expect(await runDelivery(database, job, delivery("t1"))).toEqual({ outcome: "completed" });
		expect(seen).toBe("STARTED");
		const row = await readTaskRun(database, "t1");
		expect(row).toMatchObject({ status: "SUCCESS", result: "backup done", traceback: null });
		expect(row?.date_done).not.toBeNull();
	});

	it("records a failure with its message and stack, and is not retried", async () => {
		await pending("t2");
		const job = testJob("run_backup", async () => {
			throw new Error("disk full");
		});
		expect(await runDelivery(database, job, delivery("t2", { retryLimit: 2 }))).toEqual({
			outcome: "failed",
			message: "disk full",
		});
		const row = await readTaskRun(database, "t2");
		expect(row).toMatchObject({ status: "FAILURE", result: "disk full" });
		expect(row?.traceback).toContain("Error: disk full");
	});

	it("fails clearly for a task whose body is not ported yet", async () => {
		await pending("t3", "thumbnail_check");
		const job = defineJob("thumbnail_check", z.object({}), notPortedYet("thumbnail_check"));
		await runDelivery(database, job, delivery("t3", { name: "thumbnail_check" }));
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
		expect(await runDelivery(database, job, delivery("t4"))).toEqual({ outcome: "completed" });
		expect(called).toBe(false);
		expect(await readTaskRun(database, "t4")).toMatchObject({
			status: "REVOKED",
			result: "Task stopped before execution",
		});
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
		expect(await runDelivery(database, job, delivery("t5", { name: DOWNLOAD_TASK }))).toEqual({
			outcome: "completed",
		});
		expect(checkpoints).toEqual([false, true, true]);
		expect(await readTaskRun(database, "t5")).toMatchObject({ status: "REVOKED", result: "Task stopped" });
	});

	it("ends as stopped when the handler fails after a stop", async () => {
		await pending("t6", DOWNLOAD_TASK);
		const job = testJob(DOWNLOAD_TASK, async () => {
			await database.rows(sql`UPDATE task_run SET command = 'STOP' WHERE task_id = 't6'`);
			throw new Error("aborted download");
		});
		await runDelivery(database, job, delivery("t6", { name: DOWNLOAD_TASK }));
		expect(await readTaskRun(database, "t6")).toMatchObject({ status: "REVOKED", result: "Task stopped" });
	});

	it("asks for a retry while attempts remain and fails after the last", async () => {
		await pending("t7", DOWNLOAD_TASK);
		const job = testJob(DOWNLOAD_TASK, async () => {
			throw new RetryJob("Videos failed; retrying job.");
		});
		const first = await runDelivery(database, job, delivery("t7", { name: DOWNLOAD_TASK, retryLimit: 2 }));
		expect(first.outcome).toBe("retry");
		expect((await readTaskRun(database, "t7"))?.status).toBe("RETRY");
		const last = await runDelivery(
			database,
			job,
			delivery("t7", { name: DOWNLOAD_TASK, retryCount: 2, retryLimit: 2 }),
		);
		expect(last.outcome).toBe("failed");
		expect(await readTaskRun(database, "t7")).toMatchObject({ status: "FAILURE", result: "Retry limit reached" });
	});

	it("fails without running when its data does not match the job's schema", async () => {
		await pending("t8", "restore_backup");
		let called = false;
		const job = defineJob("restore_backup", z.object({ filename: z.string() }), async () => {
			called = true;
			return null;
		});
		const outcome = await runDelivery(database, job, delivery("t8", { name: "restore_backup", data: {} }));
		expect(outcome.outcome).toBe("failed");
		expect(called).toBe(false);
		expect((await readTaskRun(database, "t8"))?.result).toMatch(/^Invalid task data: .*filename/s);
	});

	it("creates the row of a run that has none, like get_or_create", async () => {
		const job = testJob("run_backup", async () => "ok");
		await runDelivery(database, job, delivery("t9"));
		expect(await readTaskRun(database, "t9")).toMatchObject({
			name: "run_backup",
			status: "SUCCESS",
			interruptions: 0,
		});
	});
});

describe("progress", () => {
	it("is stored on the run and as a notification that expires after 60 seconds", async () => {
		await pending("0b2c9a1e-1111-4222-8333-444455556666", DOWNLOAD_TASK);
		const job = testJob(DOWNLOAD_TASK, async (_data, context) => {
			await context.progress(["Downloading 1/3", "Some Title"], { progress: 0.33, youtubeId: "dQw4w9WgXcQ" });
			return null;
		});
		await runDelivery(database, job, delivery("0b2c9a1e-1111-4222-8333-444455556666", { name: DOWNLOAD_TASK }));
		const expected = {
			title: "Downloading",
			group: "download:run",
			api_start: true,
			api_stop: true,
			level: "info",
			id: "0b2c9a1e-1111-4222-8333-444455556666",
			command: null,
			messages: ["Downloading 1/3", "Some Title"],
			progress: 0.33,
			youtube_id: "dQw4w9WgXcQ",
		};
		expect((await readTaskRun(database, "0b2c9a1e-1111-4222-8333-444455556666"))?.progress).toEqual(expected);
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
