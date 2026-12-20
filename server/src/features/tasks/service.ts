import { type SQL, sql } from "drizzle-orm";
import { z } from "zod";
import type { Database } from "../../shared/db/client.ts";
import { isTaskName, TASK_CONFIG, type TaskConfig, type TaskQueue } from "../../shared/jobs/index.ts";
import { CHANNEL_CHECKS, nextChannelChecks, nextDueChannels, nextScheduledFire } from "../../shared/jobs/schedules.ts";
import { NEWEST_FIRST, OPEN_ERROR_IDS, runPosition } from "../../shared/jobs/task-errors.ts";
import { listMessages } from "../../shared/runtime/messages.ts";
import { runVideoCounts, SCHEDULED_RUN } from "../downloads/runs.ts";
import { createScheduleService } from "./schedules.ts";
import type {
	DueChannels,
	FinishedRunGroup,
	GroupedTaskRuns,
	Notification,
	ScheduledRun,
	TaskResult,
	TaskRun,
	TaskRuns,
} from "./schema.ts";
import { runProgress, taskRow, taskRunRow } from "./schema.ts";

// Python's datetime.isoformat() of the UTC value Django reads: microseconds only when there are any.
const ROWS = sql`
	SELECT status, result, traceback, name, task_id,
		CASE WHEN date_done IS NOT NULL THEN
			to_char(date_done AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS')
			|| CASE WHEN to_char(date_done, 'US') = '000000' THEN '' ELSE '.' || to_char(date_done, 'US') END
			|| '+00:00'
		END AS date_done
	FROM task_run
`;
// JobState's Meta.ordering ["-date_done", "-pk"]; PostgreSQL sorts unfinished runs (NULL) first.
const ORDER = sql`ORDER BY date_done DESC, id DESC`;

async function select(database: Database, where: SQL): Promise<TaskResult[]> {
	const rows = z.array(taskRow).parse(await database.rows(sql`${ROWS} ${where} ${ORDER}`));
	// CharField renders the False of an unfinished run as the string "False".
	return rows.map((row) => ({
		status: row.status,
		result: row.result,
		traceback: row.traceback,
		date_done: row.date_done ?? "False",
		name: row.name,
		task_id: row.task_id,
	}));
}

// Python's str() of a JSON value, which DRF's CharField applies.
function pythonString(value: unknown): string {
	if (typeof value === "boolean") return value ? "True" : "False";
	if (value === null) return "None";
	return typeof value === "string" ? value : JSON.stringify(value);
}

function pythonBool(value: unknown): boolean {
	return Boolean(value) && !(Array.isArray(value) && value.length === 0);
}

/** NotificationSerializer: declared fields only, optional ones only when present. */
export function serializeNotification(item: Record<string, unknown>): Notification {
	const out: Notification = {};
	const has = (key: string) => Object.hasOwn(item, key);
	if (has("id")) out.id = pythonString(item.id);
	if (has("title")) out.title = pythonString(item.title);
	if (has("group")) out.group = pythonString(item.group);
	if (has("api_start")) out.api_start = pythonBool(item.api_start);
	if (has("api_stop")) out.api_stop = pythonBool(item.api_stop);
	if (has("level")) out.level = item.level;
	if (has("messages")) out.messages = Array.isArray(item.messages) ? item.messages.map(pythonString) : [];
	if (has("progress")) out.progress = item.progress === null ? null : Number(item.progress);
	if (has("command")) out.command = item.command;
	if (has("youtube_id")) out.youtube_id = item.youtube_id === null ? null : pythonString(item.youtube_id);
	return out;
}

// Runs not done yet: queued (PENDING), waiting to resume after worker loss (RETRY), or working (STARTED).
const UNFINISHED = ["PENDING", "RETRY", "STARTED"];
const FINISHED_ROW_LIMIT = 50;
// Bound the history returned by the query even when many runs form one disclosure.
const FINISHED_RUN_LIMIT = 1000;

function groupFinished(runs: TaskRun[]): FinishedRunGroup[] {
	const groups: FinishedRunGroup[] = [];
	for (const run of runs) {
		const previous = groups.at(-1);
		if (previous && run.status !== "FAILURE" && previous[0].status === run.status && previous[0].name === run.name) {
			previous.push(run);
		} else {
			if (groups.length === FINISHED_ROW_LIMIT) break;
			groups.push([run]);
		}
	}
	return groups;
}

// Progress snapshots include the catalog title as it was when the worker ran.
function progressTitle(stored: string | undefined, current: string | undefined): string | undefined {
	if (!stored || !current) return stored ?? current;
	return stored.toLowerCase() === current.toLowerCase() ? current : stored;
}

async function selectRuns(database: Database, where: SQL): Promise<TaskRun[]> {
	const rows = await database.rows(sql`
		SELECT task_id, name, status, command, progress, result, traceback,
			to_char(date_done AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS date_done
		FROM task_run ${where}
	`);
	return z
		.array(taskRunRow)
		.parse(rows)
		.map((row) => {
			const config = isTaskName(row.name) ? TASK_CONFIG[row.name] : undefined;
			// The last progress message the run wrote (JobContext.progress); a run that wrote none has none.
			const progress = runProgress.safeParse(row.progress).data;
			return {
				task_id: row.task_id,
				name: row.name,
				title: progressTitle(progress?.title, config?.title) ?? row.name,
				status: row.status,
				command: row.command,
				api_stop: config?.api_stop ?? false,
				messages: progress?.messages ?? [],
				progress: typeof progress?.progress === "number" ? progress.progress : null,
				result: row.result,
				traceback: row.traceback,
				date_done: row.date_done,
			};
		});
}

const OPEN_ERRORS = sql`WHERE id IN (${OPEN_ERROR_IDS}) ORDER BY ${NEWEST_FIRST}`;

export type DismissOutcome = "dismissed" | "not-found" | "not-failed";
export type RetryOutcome = { taskId: string } | "not-found" | "not-failed" | "invalid";

const retryRow = z.object({ name: z.string(), status: z.string(), data: z.unknown(), owns: z.boolean() });

export type TaskService = ReturnType<typeof createTaskService>;

/** The task API (django:task/views.py, task_manager.py) and the in-app notifications (common/views.py). */
export function createTaskService({
	database,
	queue,
	timeZone = "UTC",
	now = () => Date.now(),
}: {
	database: Database;
	queue: Pick<TaskQueue, "enqueue" | "requestStop">;
	/** TZ: the zone the stored schedules are read in. */
	timeZone?: string;
	now?: () => number;
}) {
	/**
	 * The next run of every scheduled task, as the dispatcher fires it, soonest first: the download run with the
	 * videos no waiting run takes, every other task whose schedule fires, and the next channel pass with how many
	 * channels it checks. A task that never fires does not show.
	 */
	async function scheduledRuns(videos: number): Promise<ScheduledRun[]> {
		const rows = z
			.array(z.object({ name: z.string(), schedule: z.string(), last_run_at: z.coerce.date().nullable() }))
			.parse(
				await database.rows(
					sql`SELECT name, schedule, last_run_at FROM task_schedule WHERE name <> ${CHANNEL_CHECKS} ORDER BY id`,
				),
			);
		const at = (next: number) => new Date(next).toISOString();
		const scheduled: ScheduledRun[] = [];
		let download: string | null = null;
		for (const row of rows) {
			if (!isTaskName(row.name)) continue;
			const next = nextScheduledFire(row.schedule, row.last_run_at, now(), timeZone);
			if (next === null) continue;
			if (row.name === "download_pending") download = at(next);
			else {
				scheduled.push({
					task_id: `${SCHEDULED_RUN}:${row.name}`,
					name: row.name,
					title: TASK_CONFIG[row.name].title,
					scheduled_at: at(next),
				});
			}
		}
		// The download run shows only when it will run; videos without a schedule wait for a manual start.
		if (download !== null) {
			scheduled.push({
				task_id: SCHEDULED_RUN,
				name: "download_pending",
				title: TASK_CONFIG.download_pending.title,
				scheduled_at: download,
				videos: { total: videos, done: 0 },
			});
		}
		const channels = await nextChannelChecks(database, now());
		if (channels) {
			scheduled.push({
				task_id: `${SCHEDULED_RUN}:${CHANNEL_CHECKS}`,
				name: CHANNEL_CHECKS,
				title: "Channel Checks",
				scheduled_at: at(channels.at),
				channels: channels.channels,
			});
		}
		// ISO instants in UTC sort as strings.
		return scheduled.sort((a, b) => a.scheduled_at.localeCompare(b.scheduled_at));
	}

	async function selectTaskRuns(finishedLimit: number): Promise<TaskRuns> {
		const [unfinished, finished] = await Promise.all([
			selectRuns(database, sql`WHERE status IN ${UNFINISHED} ORDER BY id`),
			selectRuns(
				database,
				sql`WHERE status NOT IN ${UNFINISHED} ORDER BY date_done DESC NULLS LAST, id DESC LIMIT ${finishedLimit}`,
			),
		]);
		const counts = await runVideoCounts(database, Math.trunc(now() / 1000));
		const withVideos = (run: TaskRun): TaskRun => {
			const videos = counts.runs.get(run.task_id);
			return videos ? { ...run, videos } : run;
		};
		return {
			waiting: unfinished.filter((run) => run.status !== "STARTED").map(withVideos),
			running: unfinished.filter((run) => run.status === "STARTED").map(withVideos),
			finished,
			scheduled: await scheduledRuns(counts.scheduled),
		};
	}

	return {
		/** The stored task schedules (/api/task/schedule/). */
		schedules: createScheduleService(database),
		config(name: string): TaskConfig | undefined {
			return isTaskName(name) ? TASK_CONFIG[name] : undefined;
		},
		list: () => select(database, sql``),
		listByName: (name: string) => select(database, sql`WHERE name = ${name}`),
		async get(taskId: string): Promise<TaskResult | undefined> {
			return (await select(database, sql`WHERE task_id = ${taskId}`))[0];
		},
		async start(name: string): Promise<string> {
			if (!isTaskName(name)) throw new Error(`unknown task ${name}`);
			return queue.enqueue(name, {});
		},
		stop: (taskId: string) => queue.requestStop(taskId),
		/** The admin task list: unfinished runs in queue order and the most recent finished ones. */
		runs: () => selectTaskRuns(FINISHED_ROW_LIMIT),
		async groupedRuns(): Promise<GroupedTaskRuns> {
			const { finished, ...active } = await selectTaskRuns(FINISHED_RUN_LIMIT);
			return { ...active, finished: groupFinished(finished) };
		},
		/** The channels the next channel pass checks, which its Scheduled row counts. */
		async dueChannels(): Promise<DueChannels> {
			const [next, channels] = await Promise.all([
				nextChannelChecks(database, now()),
				nextDueChannels(database, now()),
			]);
			const iso = (at: number | null) => (at === null ? null : new Date(at).toISOString());
			return {
				scheduled_at: iso(next?.at ?? null),
				channels: channels.map((channel) => ({
					...(channel.kind && { kind: channel.kind }),
					channel_id: channel.id,
					channel_name: channel.name,
					last_checked: iso(channel.checkedAt),
				})),
			};
		},
		/** Failures still waiting for attention, newest first; shared by every account. */
		openErrors: () => selectRuns(database, OPEN_ERRORS),
		/**
		 * Dismisses a failure for everyone, together with the earlier open failures of the same task, which the row
		 * stood for. The runs stay in the history.
		 */
		async dismissError(taskId: string): Promise<DismissOutcome> {
			const rows = await database.rows(sql`
				WITH target AS (SELECT id, name, status, date_done FROM task_run WHERE task_id = ${taskId}),
				-- PostgreSQL runs a data-modifying WITH query even when nothing reads it.
				dismissed AS (
					UPDATE task_run r SET acknowledged_at = now() FROM target t
					WHERE t.status = 'FAILURE' AND r.name = t.name AND r.status = 'FAILURE' AND r.acknowledged_at IS NULL
						AND ${runPosition("r")} <= ${runPosition("t")}
					RETURNING r.id
				)
				SELECT status FROM target
			`);
			const [target] = z.array(z.object({ status: z.string() })).parse(rows);
			if (!target) return "not-found";
			return target.status === "FAILURE" ? "dismissed" : "not-failed";
		},
		/**
		 * Starts a failed run's task again with the data it was queued with. A failed download run's retry
		 * works on the videos the failed run left; one that owned none, queued before runs owned videos, is a plain run.
		 */
		async retry(taskId: string): Promise<RetryOutcome> {
			const [found] = await database.rows(sql`
				SELECT name, status, data,
					EXISTS (SELECT 1 FROM task_run_video WHERE task_id = ${taskId}) AS owns
				FROM task_run WHERE task_id = ${taskId}
			`);
			if (found === undefined) return "not-found";
			const run = retryRow.parse(found);
			if (!isTaskName(run.name)) return "not-found";
			if (run.status !== "FAILURE") return "not-failed";
			const stored = typeof run.data === "object" && run.data !== null && !Array.isArray(run.data) ? run.data : {};
			const data: Record<string, unknown> = { ...stored };
			if (run.name === "download_pending") {
				delete data.retry_of;
				if (run.owns) data.retry_of = taskId;
			}
			try {
				return { taskId: await queue.enqueue(run.name, data) };
			} catch (error) {
				if (error instanceof z.ZodError) return "invalid";
				throw error;
			}
		},
		/** RuntimeStore.list_items("message:") filtered by group prefix; only admins see task progress. */
		async notifications(filter: string | undefined, isAdmin: boolean): Promise<Notification[]> {
			const items = await listMessages(database, "message:");
			if (!isAdmin) return [];
			const messages = items.filter(
				(item): item is Record<string, unknown> => typeof item === "object" && item !== null,
			);
			// The running tasks are the started task_run rows, with their current command. A run's message, the
			// progress it wrote last, lives 60 seconds and only adds that progress; a started run without one still shows
			// by its title. Messages of runs that finished, wait to resume or are queued go; messages of no run, such as
			// the YouTube access warning, stay as they are.
			const ids = messages.map((item) => String(item.id ?? ""));
			const rows = z
				.array(z.object({ task_id: z.string(), name: z.string(), status: z.string(), command: z.string().nullable() }))
				.parse(
					await database.rows(sql`
						SELECT task_id, name, status, command FROM task_run
						WHERE status = 'STARTED'${ids.length === 0 ? sql`` : sql` OR task_id IN ${ids}`}
						ORDER BY id
					`),
				);
			const runIds = new Set(rows.map((row) => row.task_id));
			const byId = new Map(messages.map((item) => [String(item.id ?? ""), item]));
			const running = rows
				.filter((row) => row.status === "STARTED")
				.map((row): Record<string, unknown> => {
					const config = isTaskName(row.name) ? TASK_CONFIG[row.name] : { title: row.name, group: "" };
					const message = byId.get(row.task_id) ?? { ...config, level: "info", id: row.task_id, messages: [] };
					if (typeof message.title === "string" && isTaskName(row.name)) {
						return { ...message, title: progressTitle(message.title, config.title), command: row.command };
					}
					return { ...message, command: row.command };
				});
			return [...running, ...messages.filter((item) => !runIds.has(String(item.id ?? "")))]
				.filter((item) => filter === undefined || String(item.group ?? "").startsWith(filter))
				.map(serializeNotification);
		},
	};
}
