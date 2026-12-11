import { type SQL, sql } from "drizzle-orm";
import { z } from "zod";
import type { Database } from "../../shared/db/client.ts";
import { isTaskName, TASK_CONFIG, type TaskConfig, type TaskQueue } from "../../shared/jobs/index.ts";
import { NEWEST_FIRST, OPEN_ERROR_IDS, runPosition } from "../../shared/jobs/task-errors.ts";
import { listMessages } from "../../shared/runtime/messages.ts";
import { createScheduleService } from "./schedules.ts";
import type { FinishedRunGroup, GroupedTaskRuns, Notification, TaskResult, TaskRun, TaskRuns } from "./schema.ts";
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
				title: progress?.title ?? config?.title ?? row.name,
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

export type TaskService = ReturnType<typeof createTaskService>;

/** The task API (django:task/views.py, task_manager.py) and the in-app notifications (common/views.py). */
export function createTaskService({
	database,
	queue,
}: {
	database: Database;
	queue: Pick<TaskQueue, "enqueue" | "requestStop">;
}) {
	async function selectTaskRuns(finishedLimit: number): Promise<TaskRuns> {
		const [unfinished, finished] = await Promise.all([
			selectRuns(database, sql`WHERE status IN ${UNFINISHED} ORDER BY id`),
			selectRuns(
				database,
				sql`WHERE status NOT IN ${UNFINISHED} ORDER BY date_done DESC NULLS LAST, id DESC LIMIT ${finishedLimit}`,
			),
		]);
		return {
			waiting: unfinished.filter((run) => run.status !== "STARTED"),
			running: unfinished.filter((run) => run.status === "STARTED"),
			finished,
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
					return { ...message, command: row.command };
				});
			return [...running, ...messages.filter((item) => !runIds.has(String(item.id ?? "")))]
				.filter((item) => filter === undefined || String(item.group ?? "").startsWith(filter))
				.map(serializeNotification);
		},
	};
}
