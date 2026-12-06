import { sql } from "drizzle-orm";
import { fromPglite, type PgBoss } from "pg-boss";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../../app.ts";
import type { PgliteDatabase } from "../../shared/db/pglite.ts";
import { createPgliteDatabase } from "../../shared/db/pglite.ts";
import { migrateAtStartup } from "../../shared/db/startup.ts";
import { createBoss, createTaskQueue, ensureQueues } from "../../shared/jobs/index.ts";
import { readJobs, readTaskRun } from "../../shared/jobs/testing.ts";
import { setMessage } from "../../shared/runtime/messages.ts";
import { TASK_JOBS } from "./jobs/index.ts";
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
