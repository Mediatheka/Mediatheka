import { sql } from "drizzle-orm";
import type { PgBoss } from "pg-boss";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { connectPostgres, type Database, type PostgresSettings } from "../db/client.ts";
import { migrateAtStartup } from "../db/startup.ts";
import { holdTestDatabase, postgresSettingsFromUrl, resetDatabase } from "../db/testing.ts";
import { createBoss, ensureQueues } from "./boss.ts";
import { TASK_NAMES } from "./catalog.ts";
import { createTaskQueue, registry } from "./queue.ts";
import { DISPATCH_QUEUE, dispatchSchedules, type Scheduler, startScheduler } from "./schedules.ts";
import { testJob, waitFor } from "./testing.ts";

// Single firing with several processes, on PostgreSQL: dispatchers racing over the same minute on their own
// connections, and two worker schedulers on the real pg-boss cron. PGlite has one connection and cannot race.

const postgresUrl = process.env.SERVER_TEST_POSTGRES_URL;
if (process.env.CI && !postgresUrl) throw new Error("SERVER_TEST_POSTGRES_URL must be set in CI");
beforeAll(
	async () => (postgresUrl ? await holdTestDatabase(postgresSettingsFromUrl(postgresUrl)) : undefined),
	600_000,
);

const jobs = registry(TASK_NAMES.map((name) => testJob(name, async () => null)));

describe.skipIf(!postgresUrl)("scheduled tasks fire once on PostgreSQL", () => {
	let settings: PostgresSettings;
	let database: Database;
	const opened: Database[] = [];
	const bosses: PgBoss[] = [];
	const schedulers: Scheduler[] = [];

	async function boss(role: "web" | "worker"): Promise<PgBoss> {
		const instance = createBoss({ settings }, { role, log: () => {} });
		await instance.start();
		bosses.push(instance);
		return instance;
	}

	function connection(): Database {
		const opening = connectPostgres(settings);
		opened.push(opening);
		return opening;
	}

	async function count(statement: ReturnType<typeof sql>): Promise<number> {
		const [row] = await database.rows(statement);
		return Number(row?.count);
	}

	beforeEach(async () => {
		settings = postgresSettingsFromUrl(postgresUrl ?? "");
		database = connectPostgres(settings);
		await resetDatabase(database);
		await migrateAtStartup(database);
	});

	afterEach(async () => {
		for (const scheduler of schedulers.splice(0)) await scheduler.stop();
		for (const instance of bosses.splice(0)) await instance.stop({ graceful: false });
		for (const opening of opened.splice(0)) await opening.close();
		await database.close();
	});

	it("queues each due schedule once when dispatchers race over the same minutes", async () => {
		const web = await boss("web");
		await ensureQueues(web, TASK_NAMES);
		await database.rows(sql`
			INSERT INTO task_schedule (name, schedule, task_config, last_run_at) VALUES
				('thumbnail_check', '* * *', '{}', NULL),
				('check_reindex', '0 3 *', '{}', '2025-01-01T03:00:00Z'),
				('run_backup', 'custom:0,30 * *', '{}', NULL)
		`);
		const dispatchers = Array.from({ length: 6 }, () => {
			const own = connection();
			return { database: own, queue: createTaskQueue({ database: own, boss: web, jobs }) };
		});
		const minutes = ["2025-01-06T10:00:00Z", "2025-01-06T10:01:00Z", "2025-01-06T10:30:00Z"];
		for (const minute of minutes) {
			await Promise.all(
				dispatchers.map((dispatcher) =>
					dispatchSchedules({ ...dispatcher, timeZone: "UTC", minute: new Date(minute) }),
				),
			);
		}
		const runs = await database.rows(
			sql`SELECT name, count(*)::int AS count FROM task_run GROUP BY name ORDER BY name`,
		);
		// thumbnail_check every minute, check_reindex once to catch up, run_backup at :00 and :30.
		expect(runs).toEqual([
			{ name: "check_reindex", count: 1 },
			{ name: "run_backup", count: 2 },
			{ name: "thumbnail_check", count: 3 },
		]);
		expect(await count(sql`SELECT count(*) FROM pgboss.job WHERE name <> ${DISPATCH_QUEUE}`)).toBe(6);
	});

	it("files one dispatch a minute with two workers and fires a schedule once", async () => {
		// The next whole minute at least 35 seconds away, so both schedulers are running before it.
		const target = Math.ceil((Date.now() + 35_000) / 60_000) * 60_000;
		const at = new Date(target);
		await database.rows(sql`
			INSERT INTO task_schedule (name, schedule, task_config, last_run_at)
			VALUES ('thumbnail_check', ${`${at.getUTCMinutes()} ${at.getUTCHours()} *`}, '{}', NULL)
		`);
		for (let index = 0; index < 2; index++) {
			const own = connection();
			const worker = await boss("worker");
			await ensureQueues(worker, TASK_NAMES);
			schedulers.push(
				await startScheduler({
					database: own,
					boss: worker,
					queue: createTaskQueue({ database: own, boss: worker, jobs }),
					timeZone: "UTC",
					pollingIntervalSeconds: 1,
					log: () => {},
				}),
			);
		}
		await waitFor(
			async () => ((await count(sql`SELECT count(*) FROM task_run`)) > 0 ? true : undefined),
			"the schedule to fire",
			target - Date.now() + 75_000,
		);
		// Long enough for a second pass of either worker to have filed a duplicate.
		await new Promise((resolve) => setTimeout(resolve, 35_000));
		expect(await count(sql`SELECT count(*) FROM task_run WHERE name = 'thumbnail_check'`)).toBe(1);
		const minute = at.toISOString();
		expect(
			await count(sql`
				SELECT count(*) FROM pgboss.job WHERE name = ${DISPATCH_QUEUE}
					AND date_trunc('minute', created_on) = ${minute}::timestamptz
			`),
		).toBe(1);
		const [row] = await database.rows(sql`SELECT last_run_at FROM task_schedule WHERE name = 'thumbnail_check'`);
		expect(new Date(String(row?.last_run_at)).getTime()).toBe(target);
	}, 240_000);
});
