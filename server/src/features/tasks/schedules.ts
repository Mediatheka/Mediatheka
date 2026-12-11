import { sql } from "drizzle-orm";
import { z } from "zod";
import type { Database } from "../../shared/db/client.ts";
import { CHANNEL_CHECKS, CrontabError, parseCrontab } from "../../shared/jobs/index.ts";
import { split } from "../../shared/lib/python.ts";

// Stored task schedules: django:task/src/config_schedule.py (ScheduleBuilder, CrontabValidator) and the schedule
// views of django:task/views.py. The worker's dispatcher (shared/jobs/schedules.ts) reads the same rows every
// minute, so a change here takes effect without a restart.

/** ScheduleBuilder.SCHEDULES: what "auto" sets a task's schedule to. */
export const DEFAULT_SCHEDULES: Readonly<Record<string, string>> = {
	update_subscribed: "0 8 *",
	download_pending: "0 16 *",
	check_reindex: "0 12 *",
	check_video_availability: "0 13 *",
	thumbnail_check: "0 17 *",
	run_backup: "0 18 0",
	// Not Django's: the playlist check of audiobooks that follow their playlist.
	check_audiobooks: "0 6 *",
};

// CrontabValidator.CONFIG: the only tasks whose schedule takes configuration, and its keys.
const CONFIG_KEYS: Readonly<Record<string, readonly string[]>> = { check_reindex: ["days"], run_backup: ["rotate"] };

/** A schedule or its configuration breaks CrontabValidator's rules; the message is Django's. */
export class ScheduleRuleError extends Error {}

/**
 * CrontabValidator.validate_cron(expression, policy=True): empty, "auto" and "off" pass; otherwise three fields,
 * optionally after "custom:", an integer minute from 0 to 59, no steps in hour and day of week, and fields croniter
 * accepts in "minute hour * * day_of_week".
 */
export function validateCron(expression: string | undefined): void {
	if (!expression || expression === "auto" || expression === "off") return;
	const fields = split(expression.startsWith("custom:") ? expression.slice("custom:".length) : expression);
	if (fields.length !== 3) throw new ScheduleRuleError("expected three cron schedule fields");
	const [minute = "", hour = "", dayOfWeek = ""] = fields;
	if (!/^[0-9]+$/.test(minute)) throw new ScheduleRuleError("Invalid value for minutes. Must be an integer.");
	if (Number(minute) > 59) throw new ScheduleRuleError("Invalid minutes. Must be between 0 and 59.");
	if (hour.includes("/") || dayOfWeek.includes("/")) {
		throw new ScheduleRuleError("invalid crontab: step expressions are unsupported");
	}
	try {
		parseCrontab(`${minute} ${hour} * * ${dayOfWeek}`);
	} catch (error) {
		if (error instanceof CrontabError) throw new ScheduleRuleError(`invalid crontab: ${error.message}`);
		throw error;
	}
}

// isinstance(value, int) on a decoded JSON value: Python's bool is an int, a JSON float is not. JSON.parse cannot
// tell 5.0 from 5, so an integral float counts as an integer here.
function pythonInt(value: unknown): number | undefined {
	if (typeof value === "boolean") return value ? 1 : 0;
	return typeof value === "number" && Number.isInteger(value) ? value : undefined;
}

/** CrontabValidator.validate_config. */
export function validateConfig(taskName: string, config: Record<string, unknown> | undefined): void {
	if (!config || Object.keys(config).length === 0) return;
	const keys = CONFIG_KEYS[taskName];
	if (!keys) throw new ScheduleRuleError(`task '${taskName}' doesn't take config`);
	for (const [key, value] of Object.entries(config)) {
		if (!keys.includes(key)) throw new ScheduleRuleError(`invalid config key for task '${taskName}'`);
		const number = pythonInt(value);
		if (key === "days" && (number === undefined || number < 1)) {
			throw new ScheduleRuleError("days must be a positive integer");
		}
		if (key === "rotate" && (number === undefined || number < 0)) {
			throw new ScheduleRuleError("rotate must be a non-negative integer");
		}
	}
}

export const scheduleRow = z.object({
	name: z.string(),
	schedule: z.string(),
	task_config: z.unknown(),
	/**
	 * "YYYY-MM-DD HH:MM:SS.ffffff" in UTC, or null: the dispatcher's anchor, which saving a schedule also sets, so
	 * it is not when the task last ran.
	 */
	last_run_at: z.string().nullable(),
	/** When a run of the task last finished, from the task history, in the same form; null when none is recorded. */
	last_done_at: z.string().nullable(),
});
export type ScheduleRow = z.infer<typeof scheduleRow>;

const SELECT = sql`
	SELECT name, schedule, task_config,
		to_char(last_run_at AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS.US') AS last_run_at,
		to_char(
			(SELECT max(date_done) FROM task_run WHERE task_run.name = task_schedule.name) AT TIME ZONE 'UTC',
			'YYYY-MM-DD HH24:MI:SS.US'
		) AS last_done_at
	FROM task_schedule
`;

export type ScheduleService = ReturnType<typeof createScheduleService>;

export function createScheduleService(database: Database) {
	const select = async (where: ReturnType<typeof sql>) =>
		z.array(scheduleRow).parse(await database.rows(sql`${SELECT} ${where}`));
	return {
		/** Every schedule but the channel-check policy. Django leaves the order to PostgreSQL; this is creation order. */
		list: () => select(sql`WHERE name <> ${CHANNEL_CHECKS} ORDER BY id`),
		async get(name: string): Promise<ScheduleRow | undefined> {
			return (await select(sql`WHERE name = ${name} AND name <> ${CHANNEL_CHECKS}`))[0];
		},
		async exists(name: string): Promise<boolean> {
			return (await database.rows(sql`SELECT 1 FROM task_schedule WHERE name = ${name}`)).length > 0;
		},
		/**
		 * ScheduleBuilder.update_schedule: creates the row if needed, sets a changed schedule with last_run_at now (so
		 * it first fires at its next occurrence) and merges the configuration, under a row lock.
		 */
		async update(name: string, schedule: string | undefined, config: Record<string, unknown> | undefined) {
			const cron = schedule === "auto" ? DEFAULT_SCHEDULES[name] : schedule;
			await database.transaction(async (tx) => {
				const created = await tx.rows(sql`
					INSERT INTO task_schedule (name, schedule, task_config) VALUES (${name}, ${cron || "off"}, '{}'::jsonb)
					ON CONFLICT (name) DO NOTHING RETURNING id
				`);
				const [row] = await tx.rows(sql`SELECT schedule FROM task_schedule WHERE name = ${name} FOR UPDATE`);
				if (cron !== undefined && (created.length > 0 || row?.schedule !== cron)) {
					await tx.rows(sql`UPDATE task_schedule SET schedule = ${cron}, last_run_at = now() WHERE name = ${name}`);
				}
				if (config && Object.keys(config).length > 0) {
					await tx.rows(sql`
						UPDATE task_schedule SET task_config = task_config || ${JSON.stringify(config)}::jsonb WHERE name = ${name}
					`);
				}
			});
			const [row] = await select(sql`WHERE name = ${name}`);
			if (!row) throw new Error(`schedule ${name} vanished after its update`);
			return row;
		},
		/**
		 * Creates a schedule with its default unless one exists, so a feature can turn its periodic task on without
		 * overriding what an administrator set; last_run_at now lets it first fire at its next occurrence.
		 */
		async ensure(name: string): Promise<void> {
			const cron = DEFAULT_SCHEDULES[name];
			if (cron === undefined) throw new Error(`task ${name} has no default schedule`);
			await database.rows(sql`
				INSERT INTO task_schedule (name, schedule, task_config, last_run_at) VALUES (${name}, ${cron}, '{}'::jsonb, now())
				ON CONFLICT (name) DO NOTHING
			`);
		},
		/** Deletes a schedule; false when there is none (the channel-check policy never counts). */
		async remove(name: string): Promise<boolean> {
			const removed = await database.rows(
				sql`DELETE FROM task_schedule WHERE name = ${name} AND name <> ${CHANNEL_CHECKS} RETURNING id`,
			);
			return removed.length > 0;
		},
	};
}
