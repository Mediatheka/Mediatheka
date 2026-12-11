import { sql } from "drizzle-orm";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../../app.ts";
import { connectPostgres, type Database } from "../../shared/db/client.ts";
import { createPgliteDatabase } from "../../shared/db/pglite.ts";
import { migrateAtStartup } from "../../shared/db/startup.ts";
import { holdTestDatabase, postgresSettingsFromUrl, resetDatabase } from "../../shared/db/testing.ts";
import { cleanupTaskHistory } from "../../shared/jobs/schedules.ts";
import { setMessage } from "../../shared/runtime/messages.ts";
import type { GroupedTaskRuns, TaskRun } from "./schema.ts";
import { createTaskService } from "./service.ts";

// Shared error acknowledgement. Runs on PGlite and, when SERVER_TEST_POSTGRES_URL is set (CI), on PostgreSQL 18.
const postgresUrl = process.env.SERVER_TEST_POSTGRES_URL;
if (process.env.CI && !postgresUrl) throw new Error("SERVER_TEST_POSTGRES_URL must be set in CI");
beforeAll(
	async () => (postgresUrl ? await holdTestDatabase(postgresSettingsFromUrl(postgresUrl)) : undefined),
	600_000,
);

type Backend = { name: string; open(): Promise<Database> };
const backends: Backend[] = [
	{
		name: "PGlite",
		async open() {
			const database = await createPgliteDatabase();
			await migrateAtStartup(database);
			return database;
		},
	},
];
if (postgresUrl) {
	backends.push({
		name: "PostgreSQL",
		async open() {
			const database = connectPostgres(postgresSettingsFromUrl(postgresUrl));
			await resetDatabase(database);
			await migrateAtStartup(database);
			return database;
		},
	});
}

const build = { version: "local", revision: "unknown" };
const unused = async (): Promise<never> => {
	throw new Error("the error routes never touch the queue");
};

describe.each(backends)("task errors on $name", (backend) => {
	let database: Database;

	beforeEach(async () => {
		database = await backend.open();
	});
	afterEach(async () => {
		await database.close();
	});

	// Each request comes from a fresh app, as from another account's browser: nothing is kept in memory.
	function request(path: string, { isAdmin = true, method = "GET", userId = 1 } = {}) {
		const tasks = createTaskService({ database, queue: { enqueue: unused, requestStop: unused } });
		return createApp({ build, start: "s1", authenticate: async () => ({ userId, isAdmin }), tasks }).request(path, {
			method,
		});
	}
	const openErrors = async (userId = 1) =>
		((await (await request("/api/task/errors/", { userId })).json()) as TaskRun[]).map((run) => run.task_id);
	const dismiss = (taskId: string, options: { isAdmin?: boolean; userId?: number } = {}) =>
		request(`/api/task/errors/${taskId}/dismiss/`, { method: "POST", ...options });

	async function runs(rows: [taskId: string, name: string, status: string, finished: string | null][]) {
		for (const [taskId, name, status, finished] of rows) {
			await database.rows(sql`
				INSERT INTO task_run (task_id, name, status, result, date_done, interruptions)
				VALUES (${taskId}, ${name}, ${status}, ${status === "FAILURE" ? "boom" : null}, ${finished}, 0)
			`);
		}
	}

	it("refuses accounts that are not administrators", async () => {
		await runs([["f1", "run_backup", "FAILURE", "2026-12-01 10:00:00+00"]]);
		for (const response of [
			await request("/api/task/errors/", { isAdmin: false }),
			await dismiss("f1", { isAdmin: false }),
		]) {
			expect(response.status).toBe(403);
			expect(await response.json()).toEqual({ detail: "You do not have permission to perform this action." });
		}
		expect(await openErrors()).toEqual(["f1"]);
	});

	it("lists the newest failure per task until a later success clears it", async () => {
		await runs([
			["backup-ok", "run_backup", "SUCCESS", "2026-12-01 09:00:00+00"],
			["backup-old", "run_backup", "FAILURE", "2026-12-01 10:00:00+00"],
			["backup-new", "run_backup", "FAILURE", "2026-12-01 11:00:00+00"],
			["check-failed", "update_subscribed", "FAILURE", "2026-12-01 12:00:00+00"],
			["check-ok", "update_subscribed", "SUCCESS", "2026-12-01 13:00:00+00"],
			["rescan-stopped", "rescan_filesystem", "REVOKED", "2026-12-01 14:00:00+00"],
		]);
		const response = await request("/api/task/errors/");
		expect(response.status).toBe(200);
		const [error] = (await response.json()) as TaskRun[];
		expect(error).toMatchObject({
			task_id: "backup-new",
			name: "run_backup",
			status: "FAILURE",
			result: "boom",
			date_done: "2026-12-01T11:00:00.000Z",
		});
		// The check failed, then succeeded: cleared without anyone dismissing it.
		expect(await openErrors()).toEqual(["backup-new"]);

		await runs([["backup-fixed", "run_backup", "SUCCESS", "2026-12-01 15:00:00+00"]]);
		expect(await openErrors()).toEqual([]);
		await runs([["backup-again", "run_backup", "FAILURE", "2026-12-01 16:00:00+00"]]);
		expect(await openErrors()).toEqual(["backup-again"]);
	});

	it("dismisses a failure for every account, keeps it in the history and reopens on the next failure", async () => {
		await runs([
			["backup-old", "run_backup", "FAILURE", "2026-12-01 10:00:00+00"],
			["backup-new", "run_backup", "FAILURE", "2026-12-01 11:00:00+00"],
			["check-failed", "update_subscribed", "FAILURE", "2026-12-01 12:00:00+00"],
		]);
		expect(await openErrors()).toEqual(["check-failed", "backup-new"]);

		const response = await dismiss("backup-new");
		expect(response.status).toBe(204);
		expect(await response.text()).toBe("");
		// Stored in the database, so another administrator's request sees the same list.
		expect(await openErrors(2)).toEqual(["check-failed"]);
		const acknowledged = await database.rows(sql`
			SELECT task_id FROM task_run WHERE acknowledged_at IS NOT NULL ORDER BY task_id
		`);
		expect(acknowledged).toEqual([{ task_id: "backup-new" }, { task_id: "backup-old" }]);
		// Dismissing twice changes nothing.
		expect((await dismiss("backup-new")).status).toBe(204);

		const history = (await (await request("/api/task/runs/?grouped=1")).json()) as GroupedTaskRuns;
		expect(history.finished.flat().map((run) => run.task_id)).toEqual(["check-failed", "backup-new", "backup-old"]);

		await runs([["backup-again", "run_backup", "FAILURE", "2026-12-01 13:00:00+00"]]);
		expect(await openErrors()).toEqual(["backup-again", "check-failed"]);
	});

	it("answers unknown runs and runs that did not fail", async () => {
		await runs([["backup-ok", "run_backup", "SUCCESS", "2026-12-01 09:00:00+00"]]);
		const unknown = await dismiss("no-such-run");
		expect(unknown.status).toBe(404);
		expect(await unknown.json()).toEqual({ error: "task ID not found" });
		const succeeded = await dismiss("backup-ok");
		expect(succeeded.status).toBe(400);
		expect(await succeeded.json()).toEqual({ error: "task did not fail" });
		expect(await database.rows(sql`SELECT 1 FROM task_run WHERE acknowledged_at IS NOT NULL`)).toEqual([]);
	});

	it("orders runs by finish time, then id, with an unfinished time as the oldest, for listing, clearing and dismissal", async () => {
		const at = "2026-12-01 10:00:00+00";
		// Inserted in id order: within one finish time the later id is the later run.
		await runs([
			["tie-fail", "run_backup", "FAILURE", at],
			["tie-ok", "run_backup", "SUCCESS", at],
			["tie-ok-first", "update_subscribed", "SUCCESS", at],
			["tie-fail-after", "update_subscribed", "FAILURE", at],
			["undated-fail", "rescan_filesystem", "FAILURE", null],
			["dated-ok", "rescan_filesystem", "SUCCESS", "2026-11-01 10:00:00+00"],
			["dated-fail", "thumbnail_check", "FAILURE", "2026-11-01 10:00:00+00"],
			["undated-ok", "thumbnail_check", "SUCCESS", null],
		]);
		// A success with the same time but a later id clears; one with an earlier id does not. A failure without a
		// time is older than any dated success; a success without a time is older than any dated failure.
		expect(await openErrors()).toEqual(["tie-fail-after", "dated-fail"]);

		await runs([
			["a", "download_pending", "FAILURE", at],
			["b", "download_pending", "FAILURE", at],
		]);
		expect(await openErrors()).toEqual(["b", "tie-fail-after", "dated-fail"]);
		// Dismissing the earlier of two tied failures leaves the later one open.
		expect((await dismiss("a")).status).toBe(204);
		expect(await openErrors()).toEqual(["b", "tie-fail-after", "dated-fail"]);
		expect((await dismiss("b")).status).toBe(204);
		expect(await openErrors()).toEqual(["tie-fail-after", "dated-fail"]);

		// An undated failure sorts before dated ones, so dismissing a dated failure covers it.
		await runs([
			["old-undated", "extract_download", "FAILURE", null],
			["dated", "extract_download", "FAILURE", "2026-10-01 10:00:00+00"],
		]);
		expect(await openErrors()).toEqual(["tie-fail-after", "dated-fail", "dated"]);
		expect((await dismiss("dated")).status).toBe(204);
		const open = await database.rows(sql`
			SELECT task_id FROM task_run WHERE name = 'extract_download' AND acknowledged_at IS NULL
		`);
		expect(open).toEqual([]);
	});

	it("keeps an open error through the history cleanup", async () => {
		await runs([
			["open-old", "run_backup", "FAILURE", "2026-01-01 10:00:00+00"],
			["older-fail", "run_backup", "FAILURE", "2025-12-01 10:00:00+00"],
			["cleared-fail", "update_subscribed", "FAILURE", "2026-01-01 10:00:00+00"],
			["clearing-ok", "update_subscribed", "SUCCESS", "2026-01-02 10:00:00+00"],
			["dismissed-fail", "rescan_filesystem", "FAILURE", "2026-01-01 10:00:00+00"],
		]);
		expect((await dismiss("dismissed-fail")).status).toBe(204);
		expect(await cleanupTaskHistory(database, new Date("2026-03-01T03:00:00Z"))).toBe(4);
		expect(await openErrors()).toEqual(["open-old"]);
		expect(await database.rows(sql`SELECT task_id FROM task_run`)).toEqual([{ task_id: "open-old" }]);
	});

	it("drops the progress message of a run that already finished from the notifications", async () => {
		await runs([
			["failed-run", "run_backup", "FAILURE", "2026-12-01 10:00:00+00"],
			["running-run", "rescan_filesystem", "STARTED", null],
		]);
		// The progress messages a run writes live 60 seconds, longer than the run that failed right after.
		const message = (id: string, title: string) => ({
			group: "setting:task",
			api_start: true,
			api_stop: false,
			title,
			level: "info",
			id,
			messages: ["Working"],
			progress: 0.5,
		});
		await setMessage(database, "message:setting:failed", message("failed-run", "Backup"), 60);
		await setMessage(database, "message:setting:running", message("running-run", "Rescan"), 60);
		await setMessage(database, "message:download:youtube-access", message("youtube-access", "YouTube"), 60);
		const ids = ((await (await request("/api/notification/")).json()) as { id: string }[]).map((item) => item.id);
		expect(ids.sort()).toEqual(["running-run", "youtube-access"]);
	});

	it("keeps an undated failure cleared when the history cleanup removes the success that cleared it", async () => {
		await runs([
			["undated-fail", "rescan_filesystem", "FAILURE", null],
			["old-ok", "rescan_filesystem", "SUCCESS", "2026-01-01 10:00:00+00"],
		]);
		expect(await openErrors()).toEqual([]);
		// Within the 30 days nothing goes; after them the success goes and the failure stays cleared.
		expect(await cleanupTaskHistory(database, new Date("2026-01-15T03:00:00Z"))).toBe(0);
		expect(await openErrors()).toEqual([]);
		expect(await cleanupTaskHistory(database, new Date("2026-03-01T03:00:00Z"))).toBe(1);
		expect(await database.rows(sql`SELECT task_id FROM task_run`)).toEqual([{ task_id: "undated-fail" }]);
		expect(await openErrors()).toEqual([]);
	});

	it("lists a running task by its current run: running ones only, with the command of the run", async () => {
		await runs([
			["started", "rescan_filesystem", "STARTED", null],
			["stopping", "download_pending", "STARTED", null],
			["resuming", "run_backup", "RETRY", null],
			["queued", "thumbnail_check", "PENDING", null],
		]);
		await database.rows(sql`UPDATE task_run SET command = 'STOP' WHERE task_id = 'stopping'`);
		// Each message is the one its run wrote last, before the stop request and before the worker was lost.
		for (const id of ["started", "stopping", "resuming", "queued"]) {
			await setMessage(
				database,
				`message:setting:${id}`,
				{ group: "setting:task", title: id, level: "info", id, api_stop: true, command: null, messages: ["Working"] },
				60,
			);
		}
		const items = (await (await request("/api/notification/")).json()) as {
			id: string;
			command?: string | null;
			messages: string[];
		}[];
		expect(
			items.map(({ id, command, messages }) => ({ id, command, messages })).sort((a, b) => a.id.localeCompare(b.id)),
		).toEqual([
			{ id: "started", command: null, messages: ["Working"] },
			{ id: "stopping", command: "STOP", messages: ["Working"] },
		]);
	});

	it("lists a started run without a live progress message by its title, without progress", async () => {
		await runs([
			["quiet", "update_subscribed", "STARTED", null],
			["done", "run_backup", "SUCCESS", "2026-12-01 10:00:00+00"],
		]);
		await database.rows(sql`UPDATE task_run SET command = 'STOP' WHERE task_id = 'quiet'`);
		await setMessage(
			database,
			"message:download:youtube-access",
			{
				group: "download:youtube",
				title: "YouTube access",
				level: "error",
				id: "youtube-access",
				messages: ["Sign in"],
			},
			60,
		);
		const items = (await (await request("/api/notification/")).json()) as Record<string, unknown>[];
		expect(items).toEqual([
			{
				id: "quiet",
				title: "Check subscriptions",
				group: "download:scan",
				api_start: true,
				api_stop: true,
				level: "info",
				messages: [],
				command: "STOP",
			},
			{
				id: "youtube-access",
				title: "YouTube access",
				group: "download:youtube",
				level: "error",
				messages: ["Sign in"],
			},
		]);
		// The group filter applies to it like to any message.
		const scans = (await (await request("/api/notification/?filter=download")).json()) as { id: string }[];
		expect(scans.map((item) => item.id)).toEqual(["quiet", "youtube-access"]);
		expect(await (await request("/api/notification/?filter=settings")).json()).toEqual([]);
	});
});
