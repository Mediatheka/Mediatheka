import { type SQL, sql } from "drizzle-orm";
import { z } from "zod";
import type { Database } from "../../shared/db/client.ts";
import { isTaskName, TASK_CONFIG, type TaskConfig, type TaskQueue } from "../../shared/jobs/index.ts";
import { listMessages } from "../../shared/runtime/messages.ts";
import { createScheduleService } from "./schedules.ts";
import type { Notification, TaskResult } from "./schema.ts";
import { taskRow } from "./schema.ts";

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

export type TaskService = ReturnType<typeof createTaskService>;

/** The task API (backend/task/views.py, task_manager.py) and the in-app notifications (common/views.py). */
export function createTaskService({
	database,
	queue,
}: {
	database: Database;
	queue: Pick<TaskQueue, "enqueue" | "requestStop">;
}) {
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
		/** RuntimeStore.list_items("message:") filtered by group prefix; only admins see task progress. */
		async notifications(filter: string | undefined, isAdmin: boolean): Promise<Notification[]> {
			const items = await listMessages(database, "message:");
			if (!isAdmin) return [];
			return items
				.filter((item): item is Record<string, unknown> => typeof item === "object" && item !== null)
				.filter((item) => filter === undefined || String(item.group ?? "").startsWith(filter))
				.map(serializeNotification);
		},
	};
}
