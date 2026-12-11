import { sql } from "drizzle-orm";
import { fromPglite, type PgBoss } from "pg-boss";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../../app.ts";
import { createPgliteDatabase, type PgliteDatabase } from "../../shared/db/pglite.ts";
import { migrateAtStartup } from "../../shared/db/startup.ts";
import { createBoss, createTaskQueue, dispatchSchedules, ensureQueues } from "../../shared/jobs/index.ts";
import recorded from "../../shared/jobs/schedule-fixtures.json" with { type: "json" };
import { TASK_JOBS } from "./jobs/index.ts";
import { createScheduleService, ScheduleRuleError, validateConfig, validateCron } from "./schedules.ts";
import { createTaskService } from "./service.ts";

describe("validateCron against CrontabValidator", () => {
	it("refuses and accepts what Django does, with its messages", () => {
		// CrontabValidator().validate_cron(value, policy=True) as recorded from Django.
		const expected = (recorded.validation as [string, string | null][]).map(([schedule, error]) => ({
			schedule,
			error,
		}));
		const answers = expected.map(({ schedule }) => {
			try {
				validateCron(schedule);
				return { schedule, error: null };
			} catch (error) {
				if (!(error instanceof ScheduleRuleError)) throw error;
				return { schedule, error: error.message };
			}
		});
		expect(answers).toEqual(expected);
	});

	it("checks configuration keys and values like validate_config", () => {
		const message = (task: string, config: Record<string, unknown>) => {
			try {
				validateConfig(task, config);
				return null;
			} catch (error) {
				return error instanceof ScheduleRuleError ? error.message : "unexpected";
			}
		};
		expect(message("thumbnail_check", {})).toBeNull();
		expect(message("thumbnail_check", { days: 1 })).toBe("task 'thumbnail_check' doesn't take config");
		expect(message("check_reindex", { rotate: 1 })).toBe("invalid config key for task 'check_reindex'");
		expect(message("check_reindex", { days: 0 })).toBe("days must be a positive integer");
		expect(message("check_reindex", { days: "5" })).toBe("days must be a positive integer");
		expect(message("check_reindex", { days: 1.5 })).toBe("days must be a positive integer");
		// Python's bool is an int: True passes as a day count, False does not.
		expect(message("check_reindex", { days: true })).toBeNull();
		expect(message("check_reindex", { days: false })).toBe("days must be a positive integer");
		expect(message("run_backup", { rotate: 0 })).toBeNull();
		expect(message("run_backup", { rotate: -1 })).toBe("rotate must be a non-negative integer");
	});
});

let database: PgliteDatabase;
let boss: PgBoss;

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

function queue() {
	return createTaskQueue({ database, boss, jobs: TASK_JOBS });
}

function app({ isAdmin = true, timeZone = "UTC" } = {}) {
	const tasks = createTaskService({ database, queue: queue() });
	return createApp({
		build: { version: "local", revision: "unknown" },
		start: "s1",
		authenticate: async () => ({ userId: 1, isAdmin }),
		tasks,
		timeZone,
	});
}

function post(path: string, body: unknown, options?: { isAdmin?: boolean }) {
	return app(options).request(path, {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify(body),
	});
}

async function answer(response: Response | Promise<Response>) {
	const resolved = await response;
	return { status: resolved.status, body: resolved.status === 204 ? null : await resolved.json() };
}

async function addSchedule(name: string, schedule: string, lastRunAt: string | null, config: object = {}) {
	await database.rows(sql`
		INSERT INTO task_schedule (name, schedule, task_config, last_run_at)
		VALUES (${name}, ${schedule}, ${JSON.stringify(config)}::jsonb, ${lastRunAt}::timestamptz)
	`);
}

describe("schedule routes", () => {
	it("refuses accounts that are not administrators", async () => {
		const notAdmin = { isAdmin: false };
		for (const response of [
			await app(notAdmin).request("/api/task/schedule/"),
			await app(notAdmin).request("/api/task/schedule/thumbnail_check/"),
			await post("/api/task/schedule/thumbnail_check/", { schedule: "0 3 *" }, notAdmin),
			await app(notAdmin).request("/api/task/schedule/thumbnail_check/", { method: "DELETE" }),
		]) {
			expect(await answer(response)).toEqual({
				status: 403,
				body: { detail: "You do not have permission to perform this action." },
			});
		}
	});

	it("lists every schedule but the channel-check policy, with last_run_at in the configured zone", async () => {
		await addSchedule("check_reindex", "0 12 *", "2026-12-06T21:02:25.481326Z", { days: 90 });
		await addSchedule("channel_checks", "auto", null);
		await addSchedule("thumbnail_check", "0 17 *", null);
		expect(await answer(app({ timeZone: "Europe/Berlin" }).request("/api/task/schedule/"))).toEqual({
			status: 200,
			body: [
				{
					name: "check_reindex",
					schedule: "0 12 *",
					schedule_human: "0 12 *",
					last_run_at: "2026-12-06T22:02:25.481326+01:00",
					last_done_at: null,
					config: { days: 90 },
				},
				{
					name: "thumbnail_check",
					schedule: "0 17 *",
					schedule_human: "0 17 *",
					last_run_at: null,
					last_done_at: null,
					config: {},
				},
			],
		});
		const missing = { status: 404, body: { detail: "No CustomPeriodicTask matches the given query." } };
		expect(await answer(app().request("/api/task/schedule/channel_checks/"))).toEqual(missing);
		expect(await answer(app().request("/api/task/schedule/no_such_task/"))).toEqual(missing);
		expect(await answer(app().request("/api/task/schedule/channel_checks/", { method: "DELETE" }))).toEqual(missing);
	});

	it("answers invalid requests like the schedule view", async () => {
		const path = "/api/task/schedule/thumbnail_check/";
		const cases: [unknown, number, unknown][] = [
			[{ schedule: "never ever" }, 400, { error: "expected three cron schedule fields" }],
			[{ schedule: "0 /1 *" }, 400, { error: "invalid crontab: step expressions are unsupported" }],
			[{ schedule: "0 5 8" }, 400, { error: "invalid crontab: [0 5 * * 8] is not acceptable, out of range" }],
			[{ schedule: 5 }, 400, { error: "expected three cron schedule fields" }],
			[{ schedule: null }, 400, { schedule: ["This field may not be null."] }],
			[{ schedule: "  " }, 400, { schedule: ["This field may not be blank."] }],
			[{ schedule: ["0 3 *"] }, 400, { schedule: ["Not a valid string."] }],
			[{ schedule: "0".repeat(129) }, 400, { schedule: ["Ensure this field has no more than 128 characters."] }],
			[{ config: [1] }, 400, { config: ['Expected a dictionary of items but got type "list".'] }],
			[
				{ schedule: null, config: "x" },
				400,
				{ schedule: ["This field may not be null."], config: ['Expected a dictionary of items but got type "str".'] },
			],
			[[], 400, { non_field_errors: ["Invalid data. Expected a dictionary, but got list."] }],
			[{}, 400, { error: "expected schedule or config key" }],
			[{ config: {} }, 400, { error: "expected schedule or config key" }],
			[{ config: { days: 3 } }, 404, { error: "schedule not found" }],
			[{ schedule: "0 3 *", config: { days: 3 } }, 400, { error: "task 'thumbnail_check' doesn't take config" }],
		];
		for (const [body, status, expected] of cases) {
			expect({ request: body, ...(await answer(post(path, body))) }).toEqual({ request: body, status, body: expected });
		}
		expect(await answer(post("/api/task/schedule/no_such_task/", { schedule: "0 3 *" }))).toEqual({
			status: 404,
			body: { error: "task name not found" },
		});
		expect(await answer(post("/api/task/schedule/channel_checks/", { schedule: "0 3 *" }))).toEqual({
			status: 404,
			body: { error: "task name not found" },
		});
		expect(await answer(post("/api/task/schedule/manual_import/", { schedule: "auto" }))).toEqual({
			status: 400,
			body: { error: "task has no default schedule" },
		});
		expect(await database.rows(sql`SELECT name FROM task_schedule`)).toEqual([]);
	});

	it("answers the last finished run from the task history, which saving a schedule leaves alone", async () => {
		const insertRun = (taskId: string, name: string, status: string, done: string | null) =>
			database.rows(sql`
				INSERT INTO task_run (task_id, name, status, date_done, interruptions)
				VALUES (${taskId}, ${name}, ${status}, ${done}::timestamptz, 0)
			`);
		await insertRun("a", "run_backup", "SUCCESS", "2026-12-07T18:00:01Z");
		await insertRun("b", "run_backup", "FAILURE", "2026-12-05T18:00:01Z");
		await insertRun("c", "run_backup", "STARTED", null);
		await insertRun("d", "thumbnail_check", "SUCCESS", "2026-12-10T17:00:00Z");
		// Switching to weekly sets the dispatcher's anchor to now, but no backup ran.
		const weekly = await answer(post("/api/task/schedule/run_backup/", { schedule: "30 3 0" }));
		expect(weekly.body).toMatchObject({ last_done_at: "2026-12-07T18:00:01Z" });
		expect((weekly.body as { last_run_at: string }).last_run_at).not.toBe("2026-12-07T18:00:01Z");
		const never = await answer(post("/api/task/schedule/check_reindex/", { schedule: "auto" }));
		expect(never.body).toMatchObject({ last_done_at: null });
	});

	it("creates, changes, configures and deletes schedules like ScheduleBuilder", async () => {
		const set = await answer(post("/api/task/schedule/check_reindex/", { schedule: "auto", config: { days: 30 } }));
		expect(set).toMatchObject({
			status: 200,
			body: { name: "check_reindex", schedule: "0 12 *", schedule_human: "0 12 *", config: { days: 30 } },
		});
		const setAt = (set.body as { last_run_at: string }).last_run_at;
		expect(setAt).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{6})?Z$/);

		// The same schedule again leaves last_run_at alone; configuration merges.
		await database.rows(sql`UPDATE task_schedule SET task_config = '{"days": 30, "kept": 1}'::jsonb`);
		const again = await answer(post("/api/task/schedule/check_reindex/", { schedule: "0 12 *", config: { days: 7 } }));
		expect(again.body).toMatchObject({ last_run_at: setAt, config: { days: 7, kept: 1 } });
		const configOnly = await answer(post("/api/task/schedule/check_reindex/", { config: { days: 9 } }));
		expect(configOnly.body).toMatchObject({ schedule: "0 12 *", last_run_at: setAt, config: { days: 9, kept: 1 } });

		const off = await answer(post("/api/task/schedule/check_reindex/", { schedule: "off" }));
		expect(off.body).toMatchObject({ schedule: "off" });
		const custom = await answer(post("/api/task/schedule/check_reindex/", { schedule: "custom:15 2,4 mon-fri" }));
		expect(custom.body).toMatchObject({ schedule: "custom:15 2,4 mon-fri" });

		expect(await answer(app().request("/api/task/schedule/check_reindex/", { method: "DELETE" }))).toEqual({
			status: 204,
			body: null,
		});
		expect((await answer(app().request("/api/task/schedule/check_reindex/"))).status).toBe(404);
	});

	it("takes effect at the dispatcher's next minute without a restart", async () => {
		const dispatch = (minute: string) =>
			dispatchSchedules({ database, queue: queue(), timeZone: "UTC", minute: new Date(minute) });
		// Times a few hours ahead: the API stamps last_run_at with the real now.
		const minute = 60_000;
		const ahead = (hours: number) => Math.floor((Date.now() + hours * 3_600_000) / minute) * minute;
		const cron = (at: number) => `${new Date(at).getUTCMinutes()} ${new Date(at).getUTCHours()} *`;
		const iso = (at: number) => new Date(at).toISOString();
		const first = ahead(2);
		const second = ahead(3);

		await post("/api/task/schedule/thumbnail_check/", { schedule: cron(first) });
		expect(await dispatch(iso(first - minute))).toEqual([]);
		expect(await dispatch(iso(first))).toEqual(["thumbnail_check"]);

		// Changing it sets last_run_at to now: the new time fires next, the old one no more.
		await post("/api/task/schedule/thumbnail_check/", { schedule: cron(second) });
		expect(await dispatch(iso(second - minute))).toEqual([]);
		expect(await dispatch(iso(second))).toEqual(["thumbnail_check"]);
		expect(await dispatch(iso(first + 86_400_000))).toEqual([]);

		await app().request("/api/task/schedule/thumbnail_check/", { method: "DELETE" });
		expect(await dispatch(iso(second + 86_400_000))).toEqual([]);
	});
});

describe("ensure", () => {
	it("creates a schedule with its default once and keeps what an administrator set", async () => {
		const schedules = createScheduleService(database);
		await schedules.ensure("check_audiobooks");
		expect(await schedules.get("check_audiobooks")).toMatchObject({ schedule: "0 6 *" });
		await schedules.update("check_audiobooks", "30 2 *", undefined);
		await schedules.ensure("check_audiobooks");
		expect(await schedules.get("check_audiobooks")).toMatchObject({ schedule: "30 2 *" });
		await expect(schedules.ensure("rescan_filesystem_unknown")).rejects.toThrow("has no default schedule");
	});
});
