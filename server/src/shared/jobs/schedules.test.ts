import { sql } from "drizzle-orm";
import { fromPglite, type PgBoss } from "pg-boss";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createMigratedPgliteDatabase, type PgliteDatabase } from "../db/pglite.ts";
import { createBoss, ensureQueues } from "./boss.ts";
import { TASK_NAMES } from "./catalog.ts";
import { createTaskQueue, registry, type TaskQueue } from "./queue.ts";
import {
	cleanupTaskHistory,
	dispatchSchedules,
	nextChannelChecks,
	nextDueChannels,
	nextScheduledFire,
} from "./schedules.ts";
import { readJobs, testJob } from "./testing.ts";

// Ports of django:task/tests/test_src/test_schedule.py with the clock injected: each dispatch is handed the
// minute it dispatches, as Procrastinate handed Django's dispatcher its periodic timestamp.

let database: PgliteDatabase;
let boss: PgBoss;
let queue: TaskQueue;

beforeEach(async () => {
	database = await createMigratedPgliteDatabase();
	boss = createBoss({ db: fromPglite(database.client), backend: "pglite" }, { role: "web" });
	await boss.start();
	await ensureQueues(boss, TASK_NAMES);
	queue = createTaskQueue({
		database,
		boss,
		jobs: registry(TASK_NAMES.map((name) => testJob(name, async () => null))),
	});
});

afterEach(async () => {
	await boss.stop({ graceful: false });
	await database.close();
});

async function addSchedule(name: string, schedule: string, lastRunAt: string | null = null, config: object = {}) {
	await database.rows(sql`
		INSERT INTO task_schedule (name, schedule, task_config, last_run_at)
		VALUES (${name}, ${schedule}, ${JSON.stringify(config)}::jsonb, ${lastRunAt}::timestamptz)
	`);
}

async function lastRunAt(name: string): Promise<string | null> {
	const [row] = await database.rows(
		sql`SELECT to_char(last_run_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS at FROM task_schedule WHERE name = ${name}`,
	);
	return (row?.at as string | null | undefined) ?? null;
}

async function runs() {
	return database.rows(sql`SELECT name, status FROM task_run ORDER BY id`);
}

function dispatch(minute: string, timeZone = "UTC") {
	return dispatchSchedules({ database, queue, timeZone, minute: new Date(minute) });
}

describe("Activity's prediction follows the dispatcher", () => {
	it("fires every stored schedule first when predicted, and never one predicted never to fire", async () => {
		const zone = "Europe/Berlin";
		const now = Date.parse("2026-01-05T10:00:30Z");
		const cases: [string, string, string | null][] = [
			// Literal "auto" is not three cron fields: the dispatcher never fires it.
			["download_pending", "auto", "2026-01-05T09:00:00Z"],
			["run_backup", "off", null],
			["check_reindex", "0 16 *", null],
			["thumbnail_check", "custom:30 9 *", "2026-01-05T09:00:00Z"],
			// Its 10:00 (Berlin) passed since its last run: caught up at the next minute.
			["check_video_availability", "0 10 *", "2026-01-05T08:00:00Z"],
			["check_audiobooks", "61 99 *", null],
		];
		for (const [name, schedule, last] of cases) await addSchedule(name, schedule, last);
		const predicted = new Map(
			cases.map(([name, schedule, last]) => [
				name,
				nextScheduledFire(schedule, last === null ? null : new Date(last), now, zone),
			]),
		);
		expect(Object.fromEntries([...predicted].map(([name, at]) => [name, at && new Date(at).toISOString()]))).toEqual({
			download_pending: null,
			run_backup: null,
			check_reindex: "2026-01-05T15:00:00.000Z",
			thumbnail_check: "2026-01-06T08:30:00.000Z",
			check_video_availability: "2026-01-05T10:01:00.000Z",
			check_audiobooks: null,
		});
		// Dispatch the next minute, the minute before each prediction, each prediction and every hour for two days.
		const minutes = new Set<number>([now + 30_000]);
		for (const at of predicted.values()) if (at !== null) minutes.add(at - 60_000).add(at);
		for (let hour = 1; hour <= 48; hour++) minutes.add(Math.floor(now / 3_600_000) * 3_600_000 + hour * 3_600_000);
		const fired = new Map<string, number>();
		for (const minute of [...minutes].filter((at) => at > now).sort((a, b) => a - b)) {
			for (const name of await dispatch(new Date(minute).toISOString(), zone)) {
				if (!fired.has(name)) fired.set(name, minute);
			}
		}
		for (const [name] of cases) expect([name, fired.get(name) ?? null]).toEqual([name, predicted.get(name)]);
	});

	it("predicts no channel pass while a scan waits or runs, as the dispatcher files none", async () => {
		await database.rows(sql`
			INSERT INTO channel (id, name, active, subscribed, last_refresh, overrides, metadata, next_subscription_check,
				subscription_schedule, check_generation, check_policy) VALUES
			('UC-due', 'due', true, true, 0, '{}', '{}', '2026-01-05T09:00:00Z', '{}', 0, 'inherit'),
			('UC-later', 'later', true, true, 0, '{}', '{}', '2026-01-05T12:00:00Z', '{}', 0, 'inherit')
		`);
		await database.rows(sql`
			INSERT INTO task_run (task_id, name, status, interruptions) VALUES ('scan', 'update_subscribed', 'PENDING', 0)
		`);
		const now = Date.parse("2026-01-05T10:00:30Z");
		// The overdue channel waits for the scan; the next pass is the one at 12:00, for the later channel alone.
		expect(await nextChannelChecks(database, now)).toEqual({ at: Date.parse("2026-01-05T12:00:00Z"), channels: 1 });
		expect(await dispatch("2026-01-05T10:01:00Z")).toEqual([]);
		for (const status of ["STARTED", "SUCCESS"]) {
			await database.rows(sql`UPDATE task_run SET status = ${status} WHERE task_id = 'scan'`);
			const next = await nextChannelChecks(database, now);
			if (status === "STARTED") expect(next).toEqual({ at: Date.parse("2026-01-05T12:00:00Z"), channels: 1 });
			// Once the scan finished, the overdue channel goes at the next minute, as the dispatcher files it.
			else expect(next).toEqual({ at: Date.parse("2026-01-05T10:01:00Z"), channels: 1 });
		}
		expect(await dispatch("2026-01-05T10:01:00Z")).toEqual(["update_subscribed"]);
	});
});

describe("dispatchSchedules", () => {
	it("queues a due schedule once per minute and cleans expired runtime values", async () => {
		await addSchedule("thumbnail_check", "0 11 *");
		await database.rows(sql`
			INSERT INTO runtime_value (key, value, expires_at) VALUES
				('message:old', '{}', now() - interval '1 minute'), ('message:new', '{}', now() + interval '1 hour')
		`);
		expect(await dispatch("2025-01-06T11:00:00Z")).toEqual(["thumbnail_check"]);
		expect(await dispatch("2025-01-06T11:00:00Z")).toEqual([]);
		expect(await runs()).toEqual([{ name: "thumbnail_check", status: "PENDING" }]);
		expect(await readJobs(database, "thumbnail_check")).toHaveLength(1);
		expect(await lastRunAt("thumbnail_check")).toBe("2025-01-06T11:00:00Z");
		expect(await database.rows(sql`SELECT key FROM runtime_value WHERE key LIKE 'message:%' ORDER BY key`)).toEqual([
			{ key: "message:new" },
		]);
	});

	it("drops the seconds of the minute it is handed", async () => {
		await addSchedule("thumbnail_check", "0 11 *");
		expect(await dispatch("2025-01-06T11:00:42.5Z")).toEqual(["thumbnail_check"]);
		expect(await lastRunAt("thumbnail_check")).toBe("2025-01-06T11:00:00Z");
	});

	it("reads the cron in the configured zone across both clock changes", async () => {
		// 03:00 CEST on the spring day, 03:00 CET on the autumn day.
		for (const minute of ["2025-03-30T01:00:00Z", "2025-10-26T02:00:00Z"]) {
			await addSchedule("thumbnail_check", "0 3 *");
			expect(await dispatch(minute, "Europe/Berlin")).toEqual(["thumbnail_check"]);
			expect(await lastRunAt("thumbnail_check")).toBe(minute);
			await database.rows(sql`DELETE FROM task_schedule`);
		}
		await addSchedule("thumbnail_check", "0 3 *");
		expect(await dispatch("2025-10-26T03:00:00Z", "Europe/Berlin")).toEqual([]);
	});

	it("fires fixed and custom schedules independently of the channel policy, never off or channel_checks", async () => {
		await addSchedule("channel_checks", "0 11 *");
		await addSchedule("update_subscribed", "custom:0 11,15 *");
		await addSchedule("check_reindex", "off", null, { days: 30 });
		expect(await dispatch("2026-01-05T11:00:00Z")).toEqual(["update_subscribed"]);
		expect(await dispatch("2026-01-05T11:00:00Z")).toEqual([]);
		expect(await runs()).toEqual([{ name: "update_subscribed", status: "PENDING" }]);
		const [job] = await readJobs(database, "update_subscribed");
		expect(job?.data).toMatchObject({ data: { automatic: "playlists" } });
		const [reindex] = await database.rows(sql`SELECT task_config FROM task_schedule WHERE name = 'check_reindex'`);
		expect(reindex?.task_config).toEqual({ days: 30 });
		expect(await lastRunAt("channel_checks")).toBeNull();
	});

	it("runs availability with refresh off and downloads without retention reconciling", async () => {
		await addSchedule("check_reindex", "off");
		await addSchedule("check_video_availability", "0 11 *");
		await addSchedule("download_pending", "0 11 *");
		expect(await dispatch("2026-01-05T11:00:00Z")).toEqual(["check_video_availability", "download_pending"]);
		expect((await readJobs(database, "check_video_availability"))[0]?.data).toMatchObject({ data: {} });
		expect((await readJobs(database, "download_pending"))[0]?.data).toMatchObject({
			data: { reconcile_retention: false },
		});
	});

	it("fires a schedule missed while the container was down once, at the first minute after", async () => {
		// Today's rule (django:task/src/schedule.py): with a last run, a schedule is due when its next occurrence
		// after that run has come, so a period missed while no worker ran fires once when the worker is back, however
		// many occurrences it missed, and then keeps its times. Without a last run it waits for an exact match.
		await addSchedule("check_reindex", "0 3 *", "2025-01-03T03:00:00Z");
		await addSchedule("thumbnail_check", "0 3 *");
		expect(await dispatch("2025-01-06T10:17:00Z")).toEqual(["check_reindex"]);
		expect(await lastRunAt("check_reindex")).toBe("2025-01-06T10:17:00Z");
		expect(await dispatch("2025-01-06T10:18:00Z")).toEqual([]);
		expect(await dispatch("2025-01-07T02:59:00Z")).toEqual([]);
		expect(await dispatch("2025-01-07T03:00:00Z")).toEqual(["check_reindex", "thumbnail_check"]);
		expect(await runs()).toHaveLength(3);
	});

	it("does not fire a schedule whose last run lies after the minute", async () => {
		await addSchedule("thumbnail_check", "* * *", "2025-01-06T11:05:00Z");
		await addSchedule("run_backup", "0 * *");
		expect(await dispatch("2025-01-06T11:00:00Z")).toEqual(["run_backup"]);
	});

	it("skips unreadable and unknown schedules and fires the others", async () => {
		await addSchedule("check_reindex", "0 r *");
		await addSchedule("no_such_task", "0 11 *");
		await addSchedule("thumbnail_check", "0 11 *");
		await addSchedule("run_backup", "0 11 * * *");
		expect(await dispatch("2026-01-05T11:00:00Z")).toEqual(["thumbnail_check"]);
		expect(await lastRunAt("no_such_task")).toBe("2026-01-05T11:00:00Z");
		expect(await lastRunAt("check_reindex")).toBeNull();
		expect(await lastRunAt("run_backup")).toBeNull();
	});

	it("starts one channel pass when a subscribed channel is due, and none while one is outstanding", async () => {
		await database.rows(sql`
			INSERT INTO channel (id, name, active, subscribed, last_refresh, overrides, metadata, next_subscription_check,
				subscription_schedule, check_generation, check_policy) VALUES
			('UC-due', 'due', true, true, 0, '{}', '{}', '2026-01-05T10:00:00Z', '{}', 0, 'inherit'),
			('UC-off', 'off', true, true, 0, '{}', '{}', '2026-01-05T10:00:00Z', '{}', 0, 'off'),
			('UC-later', 'later', true, true, 0, '{}', '{}', '2026-01-06T10:00:00Z', '{}', 0, 'inherit')
		`);
		await database.rows(sql`UPDATE channel SET kind = 'films' WHERE id = 'UC-due'`);
		expect(await nextDueChannels(database, Date.parse("2026-01-05T09:00:00Z"))).toMatchObject([
			{ id: "UC-due", kind: "films" },
		]);
		expect(await nextChannelChecks(database, Date.parse("2026-01-05T09:00:00Z"))).toEqual({
			at: Date.parse("2026-01-05T10:00:00Z"),
			channels: 1,
		});
		expect(await dispatch("2026-01-05T09:00:00Z")).toEqual([]);
		expect(await dispatch("2026-01-05T11:00:00Z")).toEqual(["update_subscribed"]);
		expect((await readJobs(database, "update_subscribed"))[0]?.data).toMatchObject({ data: { automatic: "channels" } });
		expect(await dispatch("2026-01-05T11:01:00Z")).toEqual([]);
		await database.rows(sql`UPDATE task_run SET status = 'SUCCESS', date_done = now()`);
		expect(await dispatch("2026-01-05T11:02:00Z")).toEqual(["update_subscribed"]);

		// The global policy "off" stops channels that inherit it; null next checks are due only under auto.
		await database.rows(sql`UPDATE task_run SET status = 'SUCCESS', date_done = now()`);
		await addSchedule("channel_checks", "off");
		expect(await dispatch("2026-01-05T11:03:00Z")).toEqual([]);
		await database.rows(sql`UPDATE task_schedule SET schedule = 'auto' WHERE name = 'channel_checks'`);
		await database.rows(sql`UPDATE channel SET next_subscription_check = NULL WHERE id = 'UC-later'`);
		await database.rows(sql`UPDATE channel SET subscribed = false WHERE id = 'UC-due'`);
		expect(await dispatch("2026-01-05T11:04:00Z")).toEqual(["update_subscribed"]);
	});
});

describe("cleanupTaskHistory", () => {
	it("removes finished runs older than 30 days and keeps the rest", async () => {
		await database.rows(sql`
			INSERT INTO task_run (task_id, name, status, date_done, interruptions) VALUES
				('old-success', 'run_backup', 'SUCCESS', '2026-01-01T00:00:00Z', 0),
				('old-failure', 'run_backup', 'FAILURE', '2026-01-01T00:00:00Z', 0),
				('old-revoked', 'run_backup', 'REVOKED', '2026-01-01T00:00:00Z', 0),
				('recent', 'run_backup', 'SUCCESS', '2026-01-20T00:00:00Z', 0),
				('pending', 'run_backup', 'PENDING', NULL, 0),
				('retry', 'run_backup', 'RETRY', '2025-01-01T00:00:00Z', 0)
		`);
		expect(await cleanupTaskHistory(database, new Date("2026-02-01T03:00:00Z"))).toBe(3);
		expect(await database.rows(sql`SELECT task_id FROM task_run ORDER BY task_id`)).toEqual([
			{ task_id: "pending" },
			{ task_id: "recent" },
			{ task_id: "retry" },
		]);
	});
});
