import { sql } from "drizzle-orm";
import { fromPglite, type PgBoss } from "pg-boss";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../../app.ts";
import type { PgliteDatabase } from "../../shared/db/pglite.ts";
import { createPgliteDatabase } from "../../shared/db/pglite.ts";
import { migrateAtStartup } from "../../shared/db/startup.ts";
import { transactor } from "../../shared/jobs/claim.ts";
import { createBoss, createTaskQueue, ensureQueues } from "../../shared/jobs/index.ts";
import { registry } from "../../shared/jobs/queue.ts";
import { finishDelivery, startNext } from "../../shared/jobs/run.ts";
import { gate, readJobs, readTaskRun, testJob } from "../../shared/jobs/testing.ts";
import { setMessage } from "../../shared/runtime/messages.ts";
import { TASK_JOBS } from "./jobs/index.ts";
import type { GroupedTaskRuns, TaskRuns } from "./schema.ts";
import { createTaskService } from "./service.ts";

const build = { version: "local", revision: "unknown" };
let database: PgliteDatabase;
let boss: PgBoss;

function app(isAdmin = true) {
	const tasks = createTaskService({ database, queue: createTaskQueue({ database, boss, jobs: TASK_JOBS }) });
	return createApp({ build, start: "s1", authenticate: async () => ({ userId: 1, isAdmin }), tasks });
}

function post(path: string, body?: unknown, isAdmin = true) {
	return app(isAdmin).request(path, {
		method: "POST",
		...(body === undefined ? {} : { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }),
	});
}

beforeEach(async () => {
	database = await createPgliteDatabase();
	await migrateAtStartup(database);
	// The web process's pg-boss: it sends jobs, nobody works them here.
	boss = createBoss({ db: fromPglite(database.client), backend: "pglite" }, { role: "web" });
	await boss.start();
	await ensureQueues(boss, TASK_JOBS.keys());
});

afterEach(async () => {
	await boss.stop({ graceful: false });
	await database.close();
});

describe("task routes", () => {
	it("refuses accounts that are not administrators like DRF's AdminOnly", async () => {
		for (const response of [
			await app(false).request("/api/task/by-name/"),
			await app(false).request("/api/task/by-name/download_pending/"),
			await post("/api/task/by-name/download_pending/", undefined, false),
			await post("/api/task/by-id/x/", { command: "stop" }, false),
		]) {
			expect(response.status).toBe(403);
			expect(await response.json()).toEqual({ detail: "You do not have permission to perform this action." });
		}
	});

	it("starts an allowlisted task as PENDING and queues its job", async () => {
		const response = await post("/api/task/by-name/download_pending/");
		expect(response.status).toBe(200);
		const body = (await response.json()) as { task_id: string; status: string };
		expect(Object.keys(body)).toEqual(["task_id", "status"]);
		expect(body.status).toBe("PENDING");
		expect(await readTaskRun(database, body.task_id)).toMatchObject({ name: "download_pending", status: "PENDING" });
		expect(await readJobs(database, "download_pending")).toMatchObject([
			{ id: body.task_id, state: "created", data: { task_id: body.task_id, data: {} } },
		]);

		const list = await app().request("/api/task/by-name/");
		expect(await list.json()).toEqual([
			{
				status: "PENDING",
				result: null,
				traceback: null,
				date_done: "False",
				name: "download_pending",
				task_id: body.task_id,
			},
		]);
		expect(await (await app().request("/api/task/by-name/download_pending/")).json()).toHaveLength(1);
		expect(await (await app().request("/api/task/by-name/run_backup/")).json()).toEqual([]);
		expect(await (await app().request(`/api/task/by-id/${body.task_id}/`)).json()).toMatchObject({
			task_id: body.task_id,
			status: "PENDING",
		});
	});

	it("starts a second exclusive task like Django: accepted and queued behind the first", async () => {
		const first = (await (await post("/api/task/by-name/run_backup/")).json()) as { task_id: string };
		const second = await post("/api/task/by-name/run_backup/");
		expect(second.status).toBe(200);
		expect(await second.json()).toMatchObject({ status: "PENDING" });
		expect((await readJobs(database, "run_backup")).map((job) => job.id)).toContain(first.task_id);
	});

	it("answers unknown and not startable tasks with Django's errors", async () => {
		for (const response of [
			await app().request("/api/task/by-name/no_such_task/"),
			await post("/api/task/by-name/no_such_task/"),
		]) {
			expect(response.status).toBe(404);
			expect(await response.json()).toEqual({ error: "task name not found" });
		}
		const internal = await post("/api/task/by-name/extract_download/");
		expect(internal.status).toBe(404);
		expect(await internal.json()).toEqual({ error: "can not start task through this endpoint" });
		const unknownId = await app().request("/api/task/by-id/00000000-0000-0000-0000-000000000000/");
		expect(unknownId.status).toBe(404);
		expect(await unknownId.json()).toEqual({ error: "task ID not found" });
	});

	it("formats finished runs like Django and lists unfinished ones first", async () => {
		await database.rows(sql`
			INSERT INTO task_run (task_id, name, status, result, date_done, interruptions) VALUES
				('1', 'run_backup', 'SUCCESS', 'done', '2026-12-01 10:00:00+00', 0),
				('2', 'run_backup', 'FAILURE', 'boom', '2026-12-02 10:00:00.123456+01', 0),
				('3', 'run_backup', 'STARTED', NULL, NULL, 0)
		`);
		const rows = (await (await app().request("/api/task/by-name/run_backup/")).json()) as {
			task_id: string;
			date_done: string;
		}[];
		expect(rows.map((row) => [row.task_id, row.date_done])).toEqual([
			["3", "False"],
			["2", "2026-12-02T09:00:00.123456+00:00"],
			["1", "2026-12-01T10:00:00+00:00"],
		]);
	});

	it("stops a task cooperatively and refuses kill", async () => {
		const { task_id: taskId } = (await (await post("/api/task/by-name/download_pending/")).json()) as {
			task_id: string;
		};
		const stop = await post(`/api/task/by-id/${taskId}/`, { command: "stop" });
		expect(stop.status).toBe(204);
		expect(await stop.text()).toBe("");
		expect((await readTaskRun(database, taskId))?.command).toBe("STOP");
		const kill = await post(`/api/task/by-id/${taskId}/`, { command: "kill" });
		expect(kill.status).toBe(409);
		expect(await kill.json()).toEqual({
			error: "running tasks cannot be forcibly killed; use stop for cooperative cancellation",
		});

		const { task_id: backup } = (await (await post("/api/task/by-name/run_backup/")).json()) as { task_id: string };
		expect(await (await post(`/api/task/by-id/${backup}/`, { command: "stop" })).json()).toEqual({
			error: "task can not be stopped",
		});
		expect(await (await post(`/api/task/by-id/${backup}/`, { command: "kill" })).json()).toEqual({
			error: "task can not be killed",
		});
	});

	it("validates the command before looking up the task, like the serializer", async () => {
		const unknown = "/api/task/by-id/00000000-0000-0000-0000-000000000000/";
		expect(await (await post(unknown, { command: "pause" })).json()).toEqual({
			command: ['"pause" is not a valid choice.'],
		});
		expect(await (await post(unknown, {})).json()).toEqual({ command: ["This field is required."] });
		expect(await (await post(unknown, [])).json()).toEqual({
			non_field_errors: ["Invalid data. Expected a dictionary, but got list."],
		});
		const missing = await post(unknown, { command: "stop" });
		expect(missing.status).toBe(404);
		expect(await missing.json()).toEqual({ error: "task ID not found" });
	});
});

describe("notifications", () => {
	const progress = {
		title: "Downloading",
		group: "download:run",
		api_start: true,
		api_stop: true,
		level: "info",
		id: "abc",
		command: null,
		messages: ["Downloading 1/3"],
		progress: false,
	};

	it("shows task progress to administrators, filtered by group", async () => {
		await setMessage(database, "message:download:run:abc", progress, 60);
		await setMessage(database, "message:setting:backup:def", { ...progress, group: "setting:backup", id: "def" }, 60);
		const all = await app().request("/api/notification/");
		expect(all.status).toBe(200);
		expect(await all.json()).toEqual([
			{ ...progress, progress: 0 },
			{ ...progress, group: "setting:backup", id: "def", progress: 0 },
		]);
		expect(await (await app().request("/api/notification/?filter=download")).json()).toEqual([
			{ ...progress, progress: 0 },
		]);
	});

	it("shows nothing to other accounts and rejects unknown filters", async () => {
		await setMessage(database, "message:download:run:abc", progress, 60);
		expect(await (await app(false).request("/api/notification/?filter=download")).json()).toEqual([]);
		const invalid = await app().request("/api/notification/?filter=tasks");
		expect(invalid.status).toBe(400);
		expect(await invalid.json()).toEqual({ filter: ['"tasks" is not a valid choice.'] });
	});

	it("leaves out expired messages", async () => {
		await setMessage(database, "message:download:run:abc", progress, -1);
		expect(await (await app().request("/api/notification/")).json()).toEqual([]);
	});
});

describe("task runs list", () => {
	it.each(["/api/task/runs/", "/api/task/runs/?grouped=1", "/api/task/scheduled/channels/"])(
		"refuses ordinary accounts at %s",
		async (path) => {
			await database.rows(sql`
			INSERT INTO task_run (task_id, name, status, result, date_done, interruptions) VALUES
				('1', 'rescan_filesystem', 'SUCCESS', 'secret result', '2026-12-01 10:00:00+00', 0)
		`);
			const response = await app(false).request(path);
			expect(response.status).toBe(403);
			expect(await response.json()).toEqual({ detail: "You do not have permission to perform this action." });
		},
	);

	it("groups runs into waiting, running and finished with progress, result, error and finish time", async () => {
		const progress = {
			title: "Rescan filesystem",
			group: "setting:filesystemscan",
			api_start: false,
			api_stop: false,
			level: "info",
			id: "2",
			messages: ["Rescanning files", "12/40 videos"],
			progress: 0.3,
		};
		await database.rows(sql`
			INSERT INTO task_run (task_id, name, status, result, traceback, date_done, command, progress, interruptions) VALUES
				('1', 'run_backup', 'PENDING', NULL, NULL, NULL, NULL, NULL, 0),
				('2', 'rescan_filesystem', 'STARTED', NULL, NULL, NULL, NULL, ${JSON.stringify(progress)}::jsonb, 0),
				('3', 'download_pending', 'STARTED', NULL, NULL, NULL, 'STOP', NULL, 0),
				('4', 'rescan_filesystem', 'SUCCESS', 'added 3 videos', NULL, '2026-12-01 10:00:00+00', NULL, NULL, 0),
				('5', 'run_backup', 'FAILURE', 'disk full', 'Traceback: disk full', '2026-12-02 10:00:00.5+01', NULL, NULL, 0),
				('6', 'download_pending', 'RETRY', NULL, NULL, NULL, NULL, NULL, 1),
				('7', 'gone_task', 'REVOKED', 'Task stopped', NULL, '2026-11-30 08:00:00+00', NULL, NULL, 0)
		`);
		const response = await app().request("/api/task/runs/");
		expect(response.status).toBe(200);
		const body = (await response.json()) as TaskRuns;
		expect(Object.keys(body)).toEqual(["waiting", "running", "finished", "scheduled"]);
		expect(body.waiting?.map((run) => [run.task_id, run.status])).toEqual([
			["1", "PENDING"],
			["6", "RETRY"],
		]);
		expect(body.running).toEqual([
			{
				task_id: "2",
				name: "rescan_filesystem",
				title: "Rescan filesystem",
				status: "STARTED",
				command: null,
				api_stop: false,
				messages: ["Rescanning files", "12/40 videos"],
				progress: 0.3,
				result: null,
				traceback: null,
				date_done: null,
			},
			{
				task_id: "3",
				name: "download_pending",
				title: "Downloading",
				status: "STARTED",
				command: "STOP",
				api_stop: true,
				messages: [],
				progress: null,
				result: null,
				traceback: null,
				date_done: null,
				videos: { total: 0, done: 0 },
			},
		]);
		expect(body.finished.map((run) => [run.task_id, run.status, run.result, run.traceback, run.date_done])).toEqual([
			["5", "FAILURE", "disk full", "Traceback: disk full", "2026-12-02T09:00:00.500Z"],
			["4", "SUCCESS", "added 3 videos", null, "2026-12-01T10:00:00.000Z"],
			["7", "REVOKED", "Task stopped", null, "2026-11-30T08:00:00.000Z"],
		]);
		// A run of a task no longer in the allowlist keeps its name as title and cannot be stopped.
		expect(body.finished[2]).toMatchObject({ title: "gone_task", api_stop: false });
	});

	it("follows a started run from waiting to finished", async () => {
		const { task_id: taskId } = (await (await post("/api/task/by-name/run_backup/")).json()) as { task_id: string };
		const sections = async () => {
			const { scheduled: _scheduled, ...body } = (await (await app().request("/api/task/runs/")).json()) as TaskRuns;
			return Object.entries(body)
				.filter(([, runs]) => runs.some((run) => run.task_id === taskId))
				.map(([section]) => section);
		};
		expect(await sections()).toEqual(["waiting"]);
		await database.rows(sql`UPDATE task_run SET status = 'STARTED' WHERE task_id = ${taskId}`);
		expect(await sections()).toEqual(["running"]);
		await database.rows(
			sql`UPDATE task_run SET status = 'SUCCESS', result = 'ok', date_done = now() WHERE task_id = ${taskId}`,
		);
		expect(await sections()).toEqual(["finished"]);
	});

	it("shows a rescan started from Settings as waiting, running with progress, then finished with its result", async () => {
		const queue = createTaskQueue({ database, boss, jobs: TASK_JOBS });
		const tasks = createTaskService({ database, queue });
		const settings = createApp({
			build,
			start: "s1",
			authenticate: async () => ({ userId: 1, isAdmin: true }),
			tasks,
			filesystem: { queue },
		});
		const rescan = async () => {
			const response = await settings.request("/api/appsettings/rescan-filesystem/", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ ignore_error: false }),
			});
			return ((await response.json()) as { task_id: string }).task_id;
		};
		const find = async (taskId: string) => {
			const { scheduled: _scheduled, ...body } = (await (await settings.request("/api/task/runs/")).json()) as TaskRuns;
			return Object.entries(body).flatMap(([section, runs]) =>
				runs.filter((run) => run.task_id === taskId).map((run): Record<string, unknown> => ({ section, ...run })),
			);
		};
		// The real runner works the queued job with a handler the test holds at its progress report.
		const transact = transactor(database);
		const work = async (handler: Parameters<typeof testJob>[1]) => {
			const job = testJob("rescan_filesystem", handler);
			const started = await startNext(transact, boss, registry([job]), "rescan_filesystem");
			if (!started?.delivery) throw new Error("no rescan job to start");
			return finishDelivery(transact, boss, started.definition, started.delivery);
		};

		const taskId = await rescan();
		expect(await find(taskId)).toMatchObject([{ section: "waiting", status: "PENDING", title: "Rescan filesystem" }]);
		const reported = gate();
		const proceed = gate();
		const finished = work(async (_data, context) => {
			await context.progress(["Scanning the media folder", "3 of 4 files"], { progress: 0.75 });
			reported.open();
			await proceed.promise;
			return "Added 3 videos, removed 1";
		});
		await reported.promise;
		expect(await find(taskId)).toMatchObject([
			{
				section: "running",
				status: "STARTED",
				messages: ["Scanning the media folder", "3 of 4 files"],
				progress: 0.75,
			},
		]);
		proceed.open();
		await finished;
		const [done] = await find(taskId);
		expect(done).toMatchObject({ section: "finished", status: "SUCCESS", result: "Added 3 videos, removed 1" });
		expect(done?.date_done).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);

		const failing = await rescan();
		await work(async () => {
			throw new Error("media folder is not readable");
		});
		const [failed] = await find(failing);
		expect(failed).toMatchObject({ section: "finished", status: "FAILURE", result: "media folder is not readable" });
		expect(failed?.traceback).toContain("Error: media folder is not readable");
	});

	it("keeps a rescan and a failed check visible between 200 successful checks", async () => {
		await database.rows(sql`
			INSERT INTO task_run (task_id, name, status, result, date_done, interruptions)
			SELECT 'f' || n,
				CASE WHEN n = 101 THEN 'rescan_filesystem' ELSE 'update_subscribed' END,
				CASE WHEN n = 151 THEN 'FAILURE' ELSE 'SUCCESS' END,
				CASE WHEN n = 151 THEN 'network error' ELSE 'done' END,
				'2026-12-01 00:00:00+00'::timestamptz + n * interval '1 minute', 0
			FROM generate_series(1, 202) AS n
		`);
		const grouped = await app().request("/api/task/runs/?grouped=1");
		expect(grouped.status).toBe(200);
		const { finished } = (await grouped.json()) as GroupedTaskRuns;
		expect(finished.map((group) => [group[0]?.task_id, group.length, group.at(-1)?.task_id])).toEqual([
			["f202", 51, "f152"],
			["f151", 1, "f151"],
			["f150", 49, "f102"],
			["f101", 1, "f101"],
			["f100", 100, "f1"],
		]);
		expect(finished[1]?.[0]).toMatchObject({ status: "FAILURE", result: "network error" });
		const response = await app().request("/api/task/runs/");
		expect(response.status).toBe(200);
		const flat = (await response.json()) as TaskRuns;
		expect(flat.finished.map((run) => run.task_id)).toEqual(
			Array.from({ length: 50 }, (_, index) => `f${202 - index}`),
		);
	});

	it("keeps the most recent 50 groups even when each has multiple runs", async () => {
		await database.rows(sql`
			INSERT INTO task_run (task_id, name, status, result, date_done, interruptions)
			SELECT 'f' || n, CASE WHEN (n - 1) / 2 % 2 = 0 THEN 'run_backup' ELSE 'rescan_filesystem' END,
				'SUCCESS', 'done', '2026-12-01 00:00:00+00'::timestamptz + n * interval '1 minute', 0
			FROM generate_series(1, 120) AS n
		`);
		const body = (await (await app().request("/api/task/runs/?grouped=1")).json()) as GroupedTaskRuns;
		expect(body.finished).toHaveLength(50);
		expect(body.finished[0]?.map((run) => run.task_id)).toEqual(["f120", "f119"]);
		expect(body.finished.at(-1)?.map((run) => run.task_id)).toEqual(["f22", "f21"]);
	});

	it("reads at most 1000 finished runs even if they all belong in one group", async () => {
		await database.rows(sql`
			INSERT INTO task_run (task_id, name, status, date_done, interruptions)
			SELECT 'f' || n, 'update_subscribed', 'SUCCESS', '2026-12-01 00:00:00+00', 0
			FROM generate_series(1, 1001) AS n
		`);
		const { finished } = (await (await app().request("/api/task/runs/?grouped=1")).json()) as GroupedTaskRuns;
		expect(finished).toHaveLength(1);
		expect(finished[0]).toHaveLength(1000);
		expect(finished[0]?.[0]?.task_id).toBe("f1001");
		expect(finished[0]?.at(-1)?.task_id).toBe("f2");
	});
});
