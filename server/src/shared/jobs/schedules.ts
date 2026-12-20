import { sql } from "drizzle-orm";
import type { PgBoss } from "pg-boss";
import { z } from "zod";
import type { Database, Executor } from "../db/client.ts";
import { split } from "../lib/python.ts";
import { isTaskName, type TaskName } from "./catalog.ts";
import { type Crontab, CrontabError, matchesMinute, nextOccurrence, parseCrontab } from "./crontab.ts";
import type { TaskQueue } from "./queue.ts";
import { clearedBySuccess, OPEN_ERROR_IDS } from "./task-errors.ts";

// The scheduler, ported from django:task/src/schedule.py dispatch_schedules and the periodic tasks of
// django:config/management/commands/worker.py. It is no process of its own: the worker files one
// dispatch_schedules job a minute through pg-boss's cron, which one instance claims per pass and files once per
// minute however many workers run. The stored schedules stay in task_schedule and are read here each minute, so an
// API change takes effect at the next minute; translating them into pg-boss schedules was rejected in the record
// because pg-boss has neither Django's catch-up rule nor the
// channel_checks case.

/** The global channel-check policy row: it feeds each channel's next check and never fires a task itself. */
export const CHANNEL_CHECKS = "channel_checks";

export const DISPATCH_QUEUE = "dispatch_schedules";
export const CLEANUP_QUEUE = "cleanup_task_history";

/** Finished task runs older than this are removed (cleanup_task_history). */
export const TASK_HISTORY_DAYS = 30;

// The data a schedule starts a task with: scheduled scans check playlists, channels have their own due times.
const SCHEDULED_DATA: Partial<Record<TaskName, unknown>> = {
	update_subscribed: { automatic: "playlists" },
	download_pending: { reconcile_retention: false },
};

/**
 * The cron of a stored schedule: three fields "minute hour day_of_week", optionally after "custom:", read as
 * "minute hour * * day_of_week". Null for anything else ("off", a policy word, another field count).
 * Throws CrontabError for fields croniter refuses.
 */
export function scheduleCrontab(schedule: string): Crontab | null {
	const fields = split(schedule.startsWith("custom:") ? schedule.slice("custom:".length) : schedule);
	if (fields.length !== 3) return null;
	const [minute, hour, dayOfWeek] = fields;
	return parseCrontab(`${minute} ${hour} * * ${dayOfWeek}`);
}

/**
 * Whether a schedule is due at a minute: with no last run only on an exact match, otherwise when its next
 * occurrence after the last run is at or before the minute. A period missed while no worker ran therefore fires
 * once at the first minute after, not once per missed occurrence. Occurrences are read in the zone as croniter reads
 * them: a time the clocks skip fires when they jump, a time they repeat fires at both instants. Django compares the
 * two wall clocks here, which in the repeated hour fires some occurrences every minute until the clocks reach them
 * again and others an hour late; this compares instants, so each occurrence fires once, when it comes.
 */
export function isDue(cron: Crontab, lastRunAt: Date | null, minute: number, timeZone: string): boolean {
	if (lastRunAt === null) return matchesMinute(cron, minute, timeZone);
	const next = nextOccurrence(cron, lastRunAt.getTime(), timeZone);
	return next !== null && next <= minute;
}

/**
 * When the dispatcher next fires a schedule after now: its next occurrence after the last run, or at the next
 * minute when that occurrence has passed (the catch-up rule of isDue); without a last run its next occurrence.
 */
function nextFire(cron: Crontab, lastRunAt: Date | null, now: number, timeZone: string): number | null {
	if (lastRunAt === null) return nextOccurrence(cron, now, timeZone);
	const next = nextOccurrence(cron, lastRunAt.getTime(), timeZone);
	if (next === null) return null;
	return next > now ? next : (Math.floor(now / 60_000) + 1) * 60_000;
}

/**
 * When the dispatcher next fires a stored schedule, read as the dispatcher reads it (scheduleCrontab: "auto", "off"
 * and anything but three cron fields never fire); null when it never does, including a schedule croniter refuses.
 */
export function nextScheduledFire(
	schedule: string,
	lastRunAt: Date | null,
	now: number,
	timeZone: string,
): number | null {
	let cron: Crontab | null;
	try {
		cron = scheduleCrontab(schedule);
	} catch (error) {
		if (error instanceof CrontabError) return null;
		throw error;
	}
	return cron ? nextFire(cron, lastRunAt, now, timeZone) : null;
}

/** A channel pass or a playlist scan already waits or runs: the dispatcher files no further channel pass meanwhile. */
const SCAN_OUTSTANDING = sql`
	EXISTS (SELECT 1 FROM task_run WHERE name = 'update_subscribed' AND status IN ('PENDING', 'STARTED'))
`;

// When the dispatcher next files a pass for each subscribed channel it will check, in epoch seconds on a minute: a
// channel already due, or never checked under "auto", goes at the next minute, unless a scan already waits or runs:
// the dispatcher files no pass then, so only channels due later count.
function channelFires(nextMinute: number) {
	return sql`
		SELECT d.id, d.name, d.kind, d.checked_at, GREATEST(
			ceil(extract(epoch FROM COALESCE(d.next_subscription_check, to_timestamp(${nextMinute}))) / 60) * 60,
			${nextMinute}
		) AS fire
		FROM (
			SELECT c.id, c.name, c.kind, c.next_subscription_check, c.subscription_schedule ->> 'checked_at' AS checked_at,
				CASE WHEN c.check_policy = 'inherit' THEN COALESCE(
					(SELECT s.schedule FROM task_schedule s WHERE s.name = ${CHANNEL_CHECKS}), 'auto'
				) ELSE c.check_policy END AS policy
			FROM channel c WHERE c.subscribed
		) d
		WHERE d.policy <> 'off' AND (d.next_subscription_check IS NOT NULL OR d.policy = 'auto')
			AND (NOT ${SCAN_OUTSTANDING} OR d.next_subscription_check >= to_timestamp(${nextMinute}))
	`;
}

const nextMinuteOf = (now: number) => (Math.floor(now / 60_000) + 1) * 60;

/**
 * The next channel pass: the first minute the dispatcher finds a subscribed channel due, and how many channels are
 * due by then (channelFires). Null when no channel will be checked.
 */
export async function nextChannelChecks(
	executor: Executor,
	now: number,
): Promise<{ at: number; channels: number } | null> {
	const [row] = await executor.rows(sql`
		SELECT fire, count(*) AS channels FROM (${channelFires(nextMinuteOf(now))}) f
		GROUP BY fire ORDER BY fire LIMIT 1
	`);
	return row ? { at: Number(row.fire) * 1000, channels: Number(row.channels) } : null;
}

/** One channel of the next channel pass; checkedAt is when it was last checked, in epoch ms, null when never. */
export type DueChannel = { kind?: "series" | "films"; id: string; name: string; checkedAt: number | null };

/** The channels the next channel pass checks, the ones nextChannelChecks counts, by name. */
export async function nextDueChannels(executor: Executor, now: number): Promise<DueChannel[]> {
	const rows = await executor.rows(sql`
		WITH f AS (${channelFires(nextMinuteOf(now))})
		SELECT id, name, kind, checked_at FROM f WHERE fire = (SELECT min(fire) FROM f) ORDER BY lower(name), id
	`);
	return z
		.array(z.object({ id: z.string(), name: z.string(), kind: z.string(), checked_at: z.string().nullable() }))
		.parse(rows)
		.map((row) => {
			const seconds = row.checked_at === null ? Number.NaN : Number(row.checked_at);
			return {
				...((row.kind === "series" || row.kind === "films") && { kind: row.kind }),
				id: row.id,
				name: row.name,
				checkedAt: Number.isFinite(seconds) ? seconds * 1000 : null,
			};
		});
}

const scheduleRow = z.object({
	id: z.coerce.number(),
	name: z.string(),
	schedule: z.string(),
	last_run_at: z.coerce.date().nullable(),
});

/** RuntimeStore.cleanup_expired(limit=1000): bounded removal of expired progress and notification values. */
async function cleanupExpiredRuntimeValues(executor: Executor): Promise<void> {
	await executor.rows(sql`
		DELETE FROM runtime_value WHERE key IN (
			SELECT key FROM runtime_value WHERE expires_at <= now() ORDER BY expires_at LIMIT 1000
		) AND expires_at <= now()
	`);
}

// download/src/subscriptions.py due_channels: subscribed channels whose own or inherited policy is not "off" and
// whose next check has come, or that never had one under "auto". The channel scheduler owns the schedule.
async function channelsDue(executor: Executor, minute: Date): Promise<boolean> {
	const [row] = await executor.rows(sql`
		SELECT EXISTS (
			SELECT 1 FROM (
				SELECT c.next_subscription_check,
					CASE WHEN c.check_policy = 'inherit' THEN COALESCE(
						(SELECT s.schedule FROM task_schedule s WHERE s.name = ${CHANNEL_CHECKS}), 'auto'
					) ELSE c.check_policy END AS policy
				FROM channel c WHERE c.subscribed
			) d
			WHERE d.policy <> 'off'
				AND (d.next_subscription_check <= ${minute.toISOString()}::timestamptz
					OR (d.next_subscription_check IS NULL AND d.policy = 'auto'))
		) AS due
	`);
	return row?.due === true;
}

export type DispatchOptions = {
	database: Database;
	queue: Pick<TaskQueue, "enqueue">;
	/** The TZ variable: the zone schedules are read in. */
	timeZone: string;
	/** The minute being dispatched (the cron occurrence); seconds are dropped. */
	minute: Date;
	log?: (line: string) => void;
};

/**
 * One minute of the scheduler: queues every due schedule in the same transaction as its new last_run_at, with
 * the rows locked SKIP LOCKED, so concurrent dispatchers never queue one occurrence twice. Returns the names of
 * the tasks it queued.
 */
export async function dispatchSchedules({
	database,
	queue,
	timeZone,
	minute,
	log = () => {},
}: DispatchOptions): Promise<string[]> {
	const at = new Date(Math.floor(minute.getTime() / 60_000) * 60_000);
	await cleanupExpiredRuntimeValues(database);
	return database.transaction(async (tx) => {
		const queued: string[] = [];
		if (await channelsDue(tx, at)) {
			// A single outstanding channel pass; the exclusive queue also serializes it with manual scans.
			await tx.rows(sql`SELECT pg_advisory_xact_lock(hashtext('youtube-archivar:due-channel-dispatch'))`);
			const [pending] = await tx.rows(sql`SELECT ${SCAN_OUTSTANDING} AS pending`);
			if (pending?.pending !== true) {
				await queue.enqueue("update_subscribed", { automatic: "channels" }, tx);
				queued.push("update_subscribed");
			}
		}

		const rows = z.array(scheduleRow).parse(
			await tx.rows(sql`
				SELECT id, name, schedule, last_run_at FROM task_schedule
				WHERE (last_run_at < ${at.toISOString()}::timestamptz OR last_run_at IS NULL) AND name <> ${CHANNEL_CHECKS}
				ORDER BY id
				FOR UPDATE SKIP LOCKED
			`),
		);
		for (const row of rows) {
			let cron: Crontab | null;
			try {
				cron = scheduleCrontab(row.schedule);
			} catch (error) {
				if (!(error instanceof CrontabError)) throw error;
				// Django's dispatcher fails the whole minute here; one unreadable row must not stop the others.
				log(`schedule ${row.name} skipped: invalid crontab "${row.schedule}"`);
				continue;
			}
			if (cron === null || !isDue(cron, row.last_run_at, at.getTime(), timeZone)) continue;
			if (isTaskName(row.name)) {
				await queue.enqueue(row.name, SCHEDULED_DATA[row.name] ?? {}, tx);
				queued.push(row.name);
			} else {
				log(`schedule ${row.name} names no task; nothing queued`);
			}
			await tx.rows(sql`UPDATE task_schedule SET last_run_at = ${at.toISOString()}::timestamptz WHERE id = ${row.id}`);
		}
		return queued;
	});
}

/**
 * cleanup_task_history: removes finished task runs older than 30 days; returns how many. An open error stays:
 * it is the only row that tells administrators about it. A failure a later success cleared is recorded as such
 * first, so it stays cleared when that success goes and the failure, newer or without a finish time, stays.
 */
export async function cleanupTaskHistory(database: Database, now: Date = new Date()): Promise<number> {
	return database.transaction(async (tx) => {
		await tx.rows(sql`
			UPDATE task_run f SET acknowledged_at = now()
			WHERE f.status = 'FAILURE' AND f.acknowledged_at IS NULL AND ${clearedBySuccess("f")}
		`);
		const removed = await tx.rows(sql`
			DELETE FROM task_run
			WHERE status IN ('SUCCESS', 'FAILURE', 'REVOKED')
				AND date_done < ${now.toISOString()}::timestamptz - make_interval(days => ${TASK_HISTORY_DAYS})
				AND id NOT IN (${OPEN_ERROR_IDS})
			RETURNING task_id
		`);
		return removed.length;
	});
}

export type SchedulerOptions = {
	database: Database;
	boss: PgBoss;
	queue: Pick<TaskQueue, "enqueue">;
	timeZone: string;
	pollingIntervalSeconds?: number;
	log?: (line: string) => void;
};

export type Scheduler = { stop(): Promise<void> };

/**
 * Starts the worker's scheduler: the minute dispatcher (Procrastinate's periodic "* * * * *" in Django) and the
 * daily history cleanup at 03:00 UTC ("0 3 * * *"). pg-boss's default for missed occurrences, skip, matches the
 * periodic tasks; schedules missed while no worker ran are caught up by dispatchSchedules' own rule.
 */
export async function startScheduler({
	database,
	boss,
	queue,
	timeZone,
	pollingIntervalSeconds = 2,
	log = console.log,
}: SchedulerOptions): Promise<Scheduler> {
	// One run at a time, as Django's "task:maintenance" lock; a run held by a lost worker expires.
	for (const name of [DISPATCH_QUEUE, CLEANUP_QUEUE]) {
		await boss.createQueue(name, { policy: "singleton", retryLimit: 0, expireInSeconds: 300 });
	}
	await boss.schedule(DISPATCH_QUEUE, "* * * * *", null, { tz: "UTC" });
	await boss.schedule(CLEANUP_QUEUE, "0 3 * * *", null, { tz: "UTC" });
	const options = { batchSize: 1, includeMetadata: true, pollingIntervalSeconds } as const;
	await boss.work(DISPATCH_QUEUE, options, async ([job]) => {
		if (!job) return;
		// The job is filed in the minute of its occurrence; a late run still dispatches that minute.
		const queued = await dispatchSchedules({ database, queue, timeZone, minute: job.createdOn, log });
		if (queued.length > 0) log(`scheduled tasks queued: ${queued.join(", ")}`);
	});
	await boss.work(CLEANUP_QUEUE, options, async () => {
		log(`task history cleanup: removed ${await cleanupTaskHistory(database)} runs`);
	});
	return {
		async stop() {
			await boss.offWork(DISPATCH_QUEUE);
			await boss.offWork(CLEANUP_QUEUE);
		},
	};
}
