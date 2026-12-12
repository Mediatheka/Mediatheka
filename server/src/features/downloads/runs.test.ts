import { sql } from "drizzle-orm";
import { fromPglite, type PgBoss } from "pg-boss";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../../app.ts";
import type { PgliteDatabase } from "../../shared/db/pglite.ts";
import { createPgliteDatabase } from "../../shared/db/pglite.ts";
import { download } from "../../shared/db/schema/index.ts";
import { migrateAtStartup } from "../../shared/db/startup.ts";
import { createBoss, createTaskQueue, ensureQueues } from "../../shared/jobs/index.ts";
import { readTaskRun } from "../../shared/jobs/testing.ts";
import { TASK_JOBS } from "../tasks/jobs/index.ts";
import type { TaskRuns } from "../tasks/schema.ts";
import { createTaskService } from "../tasks/service.ts";
import { claimRunVideos, finishRunVideo } from "./runs.ts";

// Download runs own their videos: what each unfinished run works on, what the next scheduled run gets, the
// video actions inside a run, and a failed run's retry.

const CH = `UC${"a".repeat(22)}`;
// 2026-12-11 15:00 UTC: the 16:00 schedule below is an hour away.
const NOW = Date.UTC(2026, 11, 11, 15, 0, 0);
let database: PgliteDatabase;
let boss: PgBoss;

function app() {
	const queue = createTaskQueue({ database, boss, jobs: TASK_JOBS });
	const tasks = createTaskService({ database, queue, now: () => NOW });
	return createApp({
		build: { version: "local", revision: "unknown" },
		start: "s1",
		authenticate: async () => ({ userId: 1, isAdmin: true }),
		tasks,
		downloads: { database, enqueue: (name, data) => queue.enqueue(name, data) },
	});
}

function request(path: string, init: RequestInit = {}) {
	return app().request(path, {
		...init,
		...(init.body === undefined ? {} : { headers: { "Content-Type": "application/json" } }),
	});
}

async function json<T>(path: string, init?: RequestInit): Promise<T> {
	return (await (await request(path, init)).json()) as T;
}

async function addVideo(id: string, metadata: Record<string, unknown> = {}, timestamp = 1) {
	await database.db.insert(download).values({
		id,
		channelId: CH,
		title: `Title ${id}`,
		status: "pending",
		videoType: "videos",
		timestamp,
		metadata: {
			channel_name: "Alpha",
			channel_indexed: true,
			duration: "1:00",
			published: "2025-01-01",
			vid_thumb_url: null,
			...metadata,
		},
	});
}

async function addRun(taskId: string, status: string, data: Record<string, unknown> = {}) {
	await database.rows(sql`
		INSERT INTO task_run (task_id, name, status, interruptions, data, result, date_done)
		VALUES (${taskId}, 'download_pending', ${status}, 0, ${JSON.stringify(data)}::jsonb,
			${status === "FAILURE" ? "Retry limit reached" : null},
			${status === "FAILURE" ? new Date(NOW).toISOString() : null}::timestamptz)
	`);
}

/** The IDs of the videos still to come of a run, as the expanded run on the Activity page loads them. */
async function videosOf(taskId: string): Promise<string[]> {
	const body = await json<{ pending: { youtube_id: string }[] }>(`/api/task/runs/${taskId}/videos/`);
	return body.pending.map((item) => item.youtube_id);
}

const runs = () => json<TaskRuns>("/api/task/runs/");

beforeEach(async () => {
	database = await createPgliteDatabase();
	await migrateAtStartup(database);
	boss = createBoss({ db: fromPglite(database.client), backend: "pglite" }, { role: "web" });
	await boss.start();
	await ensureQueues(boss, TASK_JOBS.keys());
});

afterEach(async () => {
	await boss.stop({ graceful: false });
	await database.close();
});

describe("download runs own their videos", () => {
	it("gives a starting run the pending videos and a video added meanwhile to the next run", async () => {
		await addVideo("aaaaaaaaaaa");
		await addVideo("bbbbbbbbbbb");
		await addRun("running", "STARTED");
		await claimRunVideos(database, "running", { autoOnly: false }, { now: NOW / 1000, resumed: false });
		await finishRunVideo(database, "running", "aaaaaaaaaaa");
		await database.rows(sql`DELETE FROM download WHERE id = 'aaaaaaaaaaa'`);
		await addVideo("ccccccccccc", {}, 2);

		expect(await videosOf("running")).toEqual(["bbbbbbbbbbb"]);
		// No waiting run: the added video waits for the next scheduled one.
		expect(await videosOf("scheduled")).toEqual(["ccccccccccc"]);
		const before = await runs();
		expect(before.running).toMatchObject([{ task_id: "running", videos: { total: 2, done: 1 } }]);
		// Without a download schedule nothing starts it: no Scheduled row, the videos wait for a manual start.
		expect(before.scheduled).toEqual([]);

		// A waiting run takes it instead, the next scheduled run keeps nothing.
		await addRun("waiting", "PENDING", {});
		expect(await videosOf("waiting")).toEqual(["ccccccccccc"]);
		expect(await videosOf("scheduled")).toEqual([]);
		const after = await runs();
		expect(after.waiting).toMatchObject([{ task_id: "waiting", videos: { total: 1, done: 0 } }]);
		expect(after.scheduled).toEqual([]);

		// When it starts it takes exactly those; a later start of the same run keeps them.
		await database.rows(sql`UPDATE task_run SET status = 'STARTED' WHERE task_id = 'waiting'`);
		await claimRunVideos(database, "waiting", { autoOnly: false }, { now: NOW / 1000, resumed: false });
		await addVideo("ddddddddddd", {}, 3);
		await claimRunVideos(database, "waiting", { autoOnly: false }, { now: NOW / 1000, resumed: true });
		expect(await videosOf("waiting")).toEqual(["ccccccccccc"]);
		expect(await videosOf("scheduled")).toEqual(["ddddddddddd"]);
	});

	it("lets a later run take a failure an earlier run worked on once its retry is due", async () => {
		await addVideo("aaaaaaaaaaa");
		await addRun("first", "STARTED");
		await claimRunVideos(database, "first", { autoOnly: false }, { now: 0, resumed: false });
		await finishRunVideo(database, "first", "aaaaaaaaaaa");
		const failedAt = NOW / 1000 - 21 * 60 * 60;
		await database.rows(sql`
			UPDATE download SET metadata = metadata || jsonb_build_object('message', 'Video unavailable',
				'first_failed_at', ${failedAt}::bigint, 'last_failed_at', ${failedAt}::bigint)
			WHERE id = 'aaaaaaaaaaa'
		`);
		// The earlier run keeps it among what it did, and the next run will try it again.
		expect(await videosOf("first")).toEqual([]);
		expect(await videosOf("scheduled")).toEqual(["aaaaaaaaaaa"]);
		await addRun("daily", "STARTED");
		await claimRunVideos(database, "daily", { autoOnly: false }, { now: NOW / 1000, resumed: false });
		expect(await videosOf("daily")).toEqual(["aaaaaaaaaaa"]);
		// Not due yet: a run started now leaves it.
		await database.rows(sql`
			UPDATE download SET metadata = metadata || jsonb_build_object('last_failed_at', ${NOW / 1000 - 60}::bigint)
			WHERE id = 'aaaaaaaaaaa'
		`);
		await database.rows(sql`DELETE FROM task_run_video WHERE task_id = 'daily'`);
		await addRun("early", "STARTED");
		await claimRunVideos(database, "early", { autoOnly: false }, { now: NOW / 1000, resumed: false });
		expect(await videosOf("early")).toEqual([]);
	});

	it("lets an automatic run wait with the automatic-start videos and the next scheduled run with the rest", async () => {
		await addVideo("aaaaaaaaaaa", { auto_start: true });
		await addVideo("bbbbbbbbbbb");
		await addVideo("ccccccccccc", { message: "Video unavailable", first_failed_at: NOW / 1000 - 60 });
		await database.rows(sql`
			INSERT INTO task_schedule (name, schedule, task_config) VALUES ('download_pending', '0 16 *', '{}'::jsonb)
		`);
		await addRun("auto", "PENDING", { auto_only: true });
		expect(await videosOf("auto")).toEqual(["aaaaaaaaaaa"]);
		// A failure not due for its daily retry stays visible with the scheduled run.
		expect(await videosOf("scheduled")).toEqual(["bbbbbbbbbbb", "ccccccccccc"]);
		const listed = await runs();
		expect(listed.waiting).toMatchObject([{ task_id: "auto", videos: { total: 1, done: 0 } }]);
		expect(listed.scheduled).toEqual([
			{
				task_id: "scheduled",
				name: "download_pending",
				title: "Downloading",
				scheduled_at: "2026-12-11T16:00:00.000Z",
				videos: { total: 2, done: 0 },
			},
		]);
		// A run stopped before it started takes nothing.
		await database.rows(sql`UPDATE task_run SET command = 'STOP' WHERE task_id = 'auto'`);
		expect(await videosOf("auto")).toEqual([]);
		expect(await videosOf("scheduled")).toEqual(["aaaaaaaaaaa", "bbbbbbbbbbb", "ccccccccccc"]);
		expect(await videosOf("no-such-run")).toEqual([]);
	});

	it("lists the next run of every scheduled task as the dispatcher fires it, soonest first", async () => {
		const hour = (h: number, m = 0) => new Date(Date.UTC(2026, 11, 11, h, m)).toISOString();
		await database.rows(sql`
			INSERT INTO task_schedule (name, schedule, task_config, last_run_at) VALUES
				('download_pending', '0 16 *', '{}'::jsonb, ${hour(14)}::timestamptz),
				('check_reindex', '0 12 *', '{}'::jsonb, ${hour(11)}::timestamptz),
				('run_backup', 'off', '{}'::jsonb, NULL),
				('thumbnail_check', 'custom:0 17 *', '{}'::jsonb, ${hour(14)}::timestamptz),
				('check_video_availability', 'auto', '{}'::jsonb, ${hour(14)}::timestamptz),
				('update_subscribed', '30 15 *', '{}'::jsonb, NULL),
				('channel_checks', 'auto', '{}'::jsonb, NULL)
		`);
		const channel = (id: string, policy: string, due: string | null) =>
			database.rows(sql`
				INSERT INTO channel (id, name, active, subscribed, last_refresh, overrides, metadata, check_policy,
					next_subscription_check, subscription_schedule, check_generation)
				VALUES (${id}, ${id}, true, true, 0, '{}'::jsonb, '{}'::jsonb, ${policy}, ${due}::timestamptz, '{}'::jsonb, 0)
			`);
		const scheduled = async () => (await runs()).scheduled.map((run) => ({ ...run }));

		// No channel is due: the pass is left out.
		expect((await scheduled()).map((run) => run.name)).toEqual([
			"check_reindex",
			"update_subscribed",
			"download_pending",
			"thumbnail_check",
		]);

		await channel(`UC${"b".repeat(22)}`, "inherit", hour(15, 20));
		await channel(`UC${"c".repeat(22)}`, "inherit", hour(15, 20));
		await channel(`UC${"d".repeat(22)}`, "0 9 *", hour(15, 40));
		await channel(`UC${"e".repeat(22)}`, "off", hour(15, 5));
		expect(await scheduled()).toEqual([
			// Its 12:00 passed since its last run: the dispatcher catches it up at the next minute.
			{
				task_id: "scheduled:check_reindex",
				name: "check_reindex",
				title: "Refresh channels and playlists",
				scheduled_at: hour(15, 1),
			},
			{
				task_id: "scheduled:channel_checks",
				name: "channel_checks",
				title: "Channel checks",
				scheduled_at: hour(15, 20),
				channels: 2,
			},
			{
				task_id: "scheduled:update_subscribed",
				name: "update_subscribed",
				title: "Check subscriptions",
				scheduled_at: hour(15, 30),
			},
			{
				task_id: "scheduled",
				name: "download_pending",
				title: "Downloading",
				scheduled_at: hour(16),
				videos: { total: 0, done: 0 },
			},
			// "off" and a literal "auto", which the dispatcher never fires, do not show.
			{
				task_id: "scheduled:thumbnail_check",
				name: "thumbnail_check",
				title: "Check thumbnails",
				scheduled_at: hour(17),
			},
		]);

		// The pass lists the channels it counts, by name, with when each was last checked.
		await database.rows(sql`
			UPDATE channel SET name = 'Beta', subscription_schedule = '{"checked_at": 1765454400}'::jsonb
			WHERE id = ${`UC${"b".repeat(22)}`}
		`);
		await database.rows(sql`UPDATE channel SET name = 'alpha' WHERE id = ${`UC${"c".repeat(22)}`}`);
		expect(await json("/api/task/scheduled/channels/")).toEqual({
			scheduled_at: hour(15, 20),
			channels: [
				{ channel_id: `UC${"c".repeat(22)}`, channel_name: "alpha", last_checked: null },
				{ channel_id: `UC${"b".repeat(22)}`, channel_name: "Beta", last_checked: "2025-12-11T12:00:00.000Z" },
			],
		});

		// A channel never checked under "auto" is due at the next minute, alone.
		await channel(`UC${"f".repeat(22)}`, "auto", null);
		expect(await json("/api/task/scheduled/channels/")).toEqual({
			scheduled_at: hour(15, 1),
			channels: [{ channel_id: `UC${"f".repeat(22)}`, channel_name: `UC${"f".repeat(22)}`, last_checked: null }],
		});
		expect((await scheduled())[0]).toMatchObject({ name: "check_reindex", scheduled_at: hour(15, 1) });
		expect((await scheduled())[1]).toEqual({
			task_id: "scheduled:channel_checks",
			name: "channel_checks",
			title: "Channel checks",
			scheduled_at: hour(15, 1),
			channels: 1,
		});
	});

	it("keeps ignore, forget and download now working on a run's videos", async () => {
		for (const id of ["aaaaaaaaaaa", "bbbbbbbbbbb", "ccccccccccc", "ddddddddddd"]) await addVideo(id);
		await addRun("running", "STARTED");
		await claimRunVideos(database, "running", { autoOnly: false }, { now: NOW / 1000, resumed: false });
		await finishRunVideo(database, "running", "aaaaaaaaaaa");
		await database.rows(sql`
			UPDATE download SET metadata = metadata || '{"message": "Video unavailable"}'::jsonb WHERE id = 'aaaaaaaaaaa'
		`);
		const post = (id: string, status: string) =>
			request(`/api/download/${id}/`, { method: "POST", body: JSON.stringify({ status }) });

		expect((await post("bbbbbbbbbbb", "ignore")).status).toBe(200);
		expect((await request("/api/download/ccccccccccc/", { method: "DELETE" })).status).toBe(204);
		expect(await videosOf("running")).toEqual(["ddddddddddd"]);
		expect(await json("/api/task/runs/running/videos/")).toMatchObject({
			done: [{ youtube_id: "aaaaaaaaaaa", outcome: "failed", message: "Video unavailable" }],
			pending: [{ youtube_id: "ddddddddddd", status: "pending" }],
		});

		// Download now moves the failed video into the next run, which it queues.
		expect((await post("aaaaaaaaaaa", "priority")).status).toBe(200);
		const [next] = (await runs()).waiting;
		expect(next).toMatchObject({ name: "download_pending", status: "PENDING", videos: { total: 1 } });
		expect(await videosOf(next?.task_id ?? "")).toEqual(["aaaaaaaaaaa"]);
		expect(await json("/api/task/runs/running/videos/")).toMatchObject({ done: [] });
	});

	it("lists every video of a run in one answer, done in the order finished, then the rest in queue order", async () => {
		const ids = Array.from({ length: 30 }, (_, index) => `v${String(index).padStart(10, "0")}`);
		for (const [index, id] of ids.entries()) await addVideo(id, {}, index);
		await addRun("running", "STARTED");
		await claimRunVideos(database, "running", { autoOnly: false }, { now: NOW / 1000, resumed: false });
		for (const id of ids.slice(0, 3)) await finishRunVideo(database, "running", id);
		const body = await json<{ done: { youtube_id: string }[]; pending: { youtube_id: string }[] }>(
			"/api/task/runs/running/videos/?page=2",
		);
		expect(body.done.map((item) => item.youtube_id)).toEqual(ids.slice(0, 3));
		expect(body.pending.map((item) => item.youtube_id)).toEqual(ids.slice(3));
		// The queue's own filters no longer narrow to a run.
		expect((await request("/api/download/?filter=pending&task=running")).status).toBe(400);
	});
});

describe("retrying a failed run", () => {
	it("queues a failed download run's leftovers as a new waiting run that starts them over", async () => {
		await addVideo("aaaaaaaaaaa");
		await addVideo("bbbbbbbbbbb");
		await addVideo("ccccccccccc");
		await addRun("failed", "STARTED", { auto_only: false });
		await claimRunVideos(database, "failed", { autoOnly: false }, { now: 0, resumed: false });
		await finishRunVideo(database, "failed", "aaaaaaaaaaa");
		await database.rows(sql`
			UPDATE download SET metadata = metadata
				|| '{"message": "Video unavailable", "first_failed_at": 1, "retry_task_id": "failed"}'::jsonb
			WHERE id = 'aaaaaaaaaaa'
		`);
		await database.rows(sql`DELETE FROM task_run_video WHERE video_id = 'ccccccccccc'`);
		await database.rows(sql`UPDATE task_run SET status = 'FAILURE', date_done = now() WHERE task_id = 'failed'`);

		const response = await request("/api/task/runs/failed/retry/", { method: "POST" });
		expect(response.status).toBe(200);
		const { task_id: retry } = (await response.json()) as { task_id: string; status: string };
		expect(await readTaskRun(database, retry)).toMatchObject({ name: "download_pending", status: "PENDING" });
		const [row] = await database.rows(sql`SELECT data FROM task_run WHERE task_id = ${retry}`);
		expect(row?.data).toEqual({ auto_only: false, retry_of: "failed" });
		// The failed video and the one the run never reached; not what it never had.
		expect(await videosOf(retry)).toEqual(["aaaaaaaaaaa", "bbbbbbbbbbb"]);
		expect(await videosOf("scheduled")).toEqual(["ccccccccccc"]);

		await database.rows(sql`UPDATE task_run SET status = 'STARTED' WHERE task_id = ${retry}`);
		await claimRunVideos(database, retry, { autoOnly: false, retryOf: "failed" }, { now: 0, resumed: false });
		const [cleared] = await database.rows(sql`SELECT metadata FROM download WHERE id = 'aaaaaaaaaaa'`);
		expect(cleared?.metadata).not.toHaveProperty("message");
		expect(cleared?.metadata).not.toHaveProperty("retry_task_id");
		expect(await videosOf(retry)).toEqual(["aaaaaaaaaaa", "bbbbbbbbbbb"]);
	});

	it("starts another failed task with the same data and refuses runs that did not fail", async () => {
		await database.rows(sql`
			INSERT INTO task_run (task_id, name, status, interruptions, data, result, date_done) VALUES
				('sub', 'subscribe_to', 'FAILURE', 0, '{"url_str": "https://example.com/c"}'::jsonb, 'boom', now()),
				('old', 'run_backup', 'FAILURE', 0, NULL, 'disk full', now()),
				('ok', 'run_backup', 'SUCCESS', 0, '{}'::jsonb, 'done', now())
		`);
		const sub = await json<{ task_id: string; status: string }>("/api/task/runs/sub/retry/", { method: "POST" });
		expect(sub.status).toBe("PENDING");
		const [row] = await database.rows(sql`SELECT name, data FROM task_run WHERE task_id = ${sub.task_id}`);
		expect(row).toEqual({ name: "subscribe_to", data: { url_str: "https://example.com/c" } });
		// A run queued before task_run kept its data starts with none.
		expect((await request("/api/task/runs/old/retry/", { method: "POST" })).status).toBe(200);

		const done = await request("/api/task/runs/ok/retry/", { method: "POST" });
		expect(done.status).toBe(400);
		expect(await done.json()).toEqual({ error: "task did not fail" });
		const missing = await request("/api/task/runs/missing/retry/", { method: "POST" });
		expect(missing.status).toBe(404);
	});
});
