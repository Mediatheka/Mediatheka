import { sql } from "drizzle-orm";
import {
	bigint,
	check,
	index,
	jsonb,
	pgTable,
	primaryKey,
	smallint,
	text,
	timestamp,
	varchar,
} from "drizzle-orm/pg-core";
import { MAX_ID_LENGTH } from "../../sources/index.ts";
import { safeInteger } from "./safe-integer.ts";

export const taskRun = pgTable(
	"task_run",
	{
		id: bigint("id", { mode: "number" }).primaryKey().generatedByDefaultAsIdentity(),
		// API task ID: Procrastinate's numeric IDs for old rows, the pg-boss job UUID for new ones.
		taskId: varchar("task_id", { length: 64 }).notNull().unique("task_run_task_id_key"),
		name: varchar("name", { length: 128 }).notNull(),
		status: varchar("status", { length: 16 }).notNull(),
		result: text("result"),
		traceback: text("traceback"),
		dateDone: timestamp("date_done", { withTimezone: true }),
		command: varchar("command", { length: 16 }),
		progress: jsonb("progress"),
		interruptions: smallint("interruptions").notNull(),
		// Target-only: an outstanding Procrastinate job translated at cutover, enqueued once and cleared.
		payload: jsonb("payload"),
		// Target-only: when this failure stopped counting as open: an administrator dismissed it for everyone, or
		// the history cleanup recorded that a later success cleared it before removing that success. Null otherwise.
		acknowledgedAt: timestamp("acknowledged_at", { withTimezone: true }),
		// Target-only: the job data the run was queued with, so a failed run can start again the same way.
		// Null for runs queued before it was kept.
		data: jsonb("data"),
	},
	(t) => [
		safeInteger("task_run", t.id),
		check("task_run_interruptions_check", sql`${t.interruptions} >= 0`),
		index("task_run_task_id_like_idx").on(t.taskId.op("varchar_pattern_ops")),
	],
);

// Target-only: the videos a download run took on when it started. A run owns them until it ends; finished_at
// marks the ones it worked on (downloaded, ignored or failed). Waiting runs own nothing yet: which pending videos they
// will take follows from the queue (features/downloads/runs.ts). The video ID has no foreign key: a downloaded video
// leaves the download table, a forgotten one leaves both.
export const taskRunVideo = pgTable(
	"task_run_video",
	{
		taskId: varchar("task_id", { length: 64 })
			.notNull()
			.references(() => taskRun.taskId, { onDelete: "cascade" }),
		videoId: varchar("video_id", { length: MAX_ID_LENGTH }).notNull(),
		finishedAt: timestamp("finished_at", { withTimezone: true }),
	},
	(t) => [
		primaryKey({ columns: [t.taskId, t.videoId], name: "task_run_video_pkey" }),
		index("task_run_video_video_id_idx").on(t.videoId),
	],
);

export const taskSchedule = pgTable(
	"task_schedule",
	{
		id: bigint("id", { mode: "number" }).primaryKey().generatedByDefaultAsIdentity(),
		name: varchar("name", { length: 128 }).notNull().unique("task_schedule_name_key"),
		// Not always cron: "minute hour day_of_week", "custom:…", or the channel_checks policy.
		schedule: varchar("schedule", { length: 128 }).notNull(),
		taskConfig: jsonb("task_config").notNull(),
		lastRunAt: timestamp("last_run_at", { withTimezone: true }),
	},
	(t) => [
		safeInteger("task_schedule", t.id),
		index("task_schedule_name_like_idx").on(t.name.op("varchar_pattern_ops")),
	],
);
