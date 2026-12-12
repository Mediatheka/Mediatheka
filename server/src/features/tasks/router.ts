import { Hono } from "hono";
import { CHANNEL_CHECKS } from "../../shared/jobs/index.ts";
import { drfDateTime } from "../../shared/lib/datetime.ts";
import { charField, FieldError, type Json, pyStr, pyStrip } from "../../shared/lib/drf-fields.ts";
import { length } from "../../shared/lib/python.ts";
import { readBody } from "../../shared/lib/request-body.ts";
import { type AuthEnv, type Authenticate, requireAdmin, requireAuth } from "../../shared/middleware/auth.ts";
import { DEFAULT_SCHEDULES, type ScheduleRow, ScheduleRuleError, validateConfig, validateCron } from "./schedules.ts";
import { NOTIFICATION_FILTERS, type StartedTask, TASK_COMMANDS } from "./schema.ts";
import type { TaskService } from "./service.ts";

function pythonType(value: unknown): string {
	if (Array.isArray(value)) return "list";
	if (value === null) return "NoneType";
	if (typeof value === "string") return "str";
	if (typeof value === "boolean") return "bool";
	if (typeof value === "number") return Number.isInteger(value) ? "int" : "float";
	return "dict";
}

function pythonString(value: unknown): string {
	if (typeof value === "boolean") return value ? "True" : "False";
	return typeof value === "string" ? value : JSON.stringify(value);
}

/** DRF's ChoiceField: the validated choice, or the errors of the field. */
function choice<T extends string>(
	choices: readonly T[],
	present: boolean,
	value: unknown,
	required: boolean,
): { value: T | undefined } | { errors: string[] } {
	if (!present) return required ? { errors: ["This field is required."] } : { value: undefined };
	if (value === null) return { errors: ["This field may not be null."] };
	const match = choices.find((candidate) => candidate === pythonString(value));
	return match === undefined ? { errors: [`"${pythonString(value)}" is not a valid choice.`] } : { value: match };
}

const TASK_NAME_NOT_FOUND = { error: "task name not found" };
const TASK_ID_NOT_FOUND = { error: "task ID not found" };
const SCHEDULE_NOT_FOUND = { detail: "No CustomPeriodicTask matches the given query." };
const SCHEDULE_MAX_LENGTH = 128;

/** CustomPeriodicTaskSerializer. */
function representSchedule(row: ScheduleRow, timeZone: string) {
	return {
		name: row.name,
		schedule: row.schedule,
		schedule_human: row.schedule,
		last_run_at: row.last_run_at === null ? null : drfDateTime(row.last_run_at, timeZone),
		// Not Django's: what the settings show as the last run, since last_run_at moves when a schedule is saved.
		last_done_at: row.last_done_at === null ? null : drfDateTime(row.last_done_at, timeZone),
		config: row.task_config,
	};
}

function isDict(value: unknown): value is Record<string, Json> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** TaskCreateDataSerializer: schedule a CharField of at most 128 characters, config a DictField, both optional. */
function scheduleData(
	data: Record<string, Json>,
): { schedule: string | undefined; config: Record<string, Json> | undefined } | { errors: Record<string, string[]> } {
	const errors: Record<string, string[]> = {};
	let schedule: string | undefined;
	let config: Record<string, Json> | undefined;
	if (Object.hasOwn(data, "schedule")) {
		const value = data.schedule;
		if (value === null || value === undefined) {
			errors.schedule = ["This field may not be null."];
		} else {
			const tooLong = `Ensure this field has no more than ${SCHEDULE_MAX_LENGTH} characters.`;
			try {
				schedule = charField({ allowNull: false }).parse(value);
				if (length(schedule) > SCHEDULE_MAX_LENGTH) errors.schedule = [tooLong];
			} catch (error) {
				if (!(error instanceof FieldError)) throw error;
				// The length validator runs beside the null and surrogate ones; blank and type errors stop first.
				const validator = /^(Null|Surrogate) characters/.test(error.message);
				const long = validator && length(pyStrip(pyStr(value))) > SCHEDULE_MAX_LENGTH;
				errors.schedule = long ? [tooLong, error.message] : [error.message];
			}
		}
	}
	if (Object.hasOwn(data, "config")) {
		const value = data.config;
		if (value === null || value === undefined) errors.config = ["This field may not be null."];
		else if (!isDict(value)) errors.config = [`Expected a dictionary of items but got type "${pythonType(value)}".`];
		else config = value;
	}
	return Object.keys(errors).length > 0 ? { errors } : { schedule, config };
}

/**
 * /api/task/by-name/, /by-name/<name>/, /by-id/<id>/, /schedule/, /schedule/<name>/ (django:task/views.py) and
 * /api/notification/ (common/views.py), plus the admin task list /api/task/runs/ and its open errors /api/task/errors/. timeZone is Django's TIME_ZONE, the TZ variable.
 */
export function tasksRouter({
	tasks,
	authenticate,
	timeZone = "UTC",
}: {
	tasks: TaskService;
	authenticate: Authenticate;
	timeZone?: string;
}) {
	const admin = [requireAuth(authenticate), requireAdmin] as const;
	// Django's slug path converter: other IDs and names never reach the task views.
	return (
		new Hono<AuthEnv>()
			.get("/api/task/by-name/", ...admin, async (c) => c.json(await tasks.list()))
			.get("/api/task/runs/", ...admin, async (c) =>
				c.json(c.req.query("grouped") === "1" ? await tasks.groupedRuns() : await tasks.runs()),
			)
			.get("/api/task/errors/", ...admin, async (c) => c.json(await tasks.openErrors()))
			// Not Django's: the channels of the next channel pass, which Activity's Scheduled row lists.
			.get("/api/task/scheduled/channels/", ...admin, async (c) => c.json(await tasks.dueChannels()))
			.post("/api/task/errors/:task_id{[-a-zA-Z0-9_]+}/dismiss/", ...admin, async (c) => {
				const outcome = await tasks.dismissError(c.req.param("task_id"));
				if (outcome === "not-found") return c.json(TASK_ID_NOT_FOUND, 404);
				if (outcome === "not-failed") return c.json({ error: "task did not fail" }, 400);
				return c.body(null, 204);
			})
			// Not Django's: a failed run starts again with the same data.
			.post("/api/task/runs/:task_id{[-a-zA-Z0-9_]+}/retry/", ...admin, async (c) => {
				const outcome = await tasks.retry(c.req.param("task_id"));
				if (outcome === "not-found") return c.json(TASK_ID_NOT_FOUND, 404);
				if (outcome === "not-failed") return c.json({ error: "task did not fail" }, 400);
				if (outcome === "invalid") return c.json({ error: "the task's data is no longer valid" }, 400);
				return c.json({ task_id: outcome.taskId, status: "PENDING" } satisfies StartedTask);
			})
			.get("/api/task/by-name/:task_name{[-a-zA-Z0-9_]+}/", ...admin, async (c) => {
				const name = c.req.param("task_name");
				if (!tasks.config(name)) return c.json(TASK_NAME_NOT_FOUND, 404);
				return c.json(await tasks.listByName(name));
			})
			.post("/api/task/by-name/:task_name{[-a-zA-Z0-9_]+}/", ...admin, async (c) => {
				const name = c.req.param("task_name");
				const config = tasks.config(name);
				if (!config) return c.json(TASK_NAME_NOT_FOUND, 404);
				if (!config.api_start) return c.json({ error: "can not start task through this endpoint" }, 404);
				const taskId = await tasks.start(name);
				return c.json({ task_id: taskId, status: "PENDING" } satisfies StartedTask);
			})
			.get("/api/task/by-id/:task_id{[-a-zA-Z0-9_]+}/", ...admin, async (c) => {
				const task = await tasks.get(c.req.param("task_id"));
				return task ? c.json(task) : c.json(TASK_ID_NOT_FOUND, 404);
			})
			.post("/api/task/by-id/:task_id{[-a-zA-Z0-9_]+}/", ...admin, async (c) => {
				const body = await readBody(c.req.raw);
				if ("status" in body) return c.json({ detail: body.detail }, body.status);
				if (typeof body.data !== "object" || body.data === null || Array.isArray(body.data)) {
					return c.json(
						{ non_field_errors: [`Invalid data. Expected a dictionary, but got ${pythonType(body.data)}.`] },
						400,
					);
				}
				const data = body.data as Record<string, unknown>;
				const command = choice(TASK_COMMANDS, Object.hasOwn(data, "command"), data.command, true);
				if ("errors" in command) return c.json({ command: command.errors }, 400);

				const taskId = c.req.param("task_id");
				const task = await tasks.get(taskId);
				if (!task) return c.json(TASK_ID_NOT_FOUND, 404);
				// A run of a task that is no longer allowlisted (Django answers these with a server error).
				const stoppable = tasks.config(task.name)?.api_stop ?? false;
				if (command.value === "stop") {
					if (!stoppable) return c.json({ error: "task can not be stopped" }, 400);
					await tasks.stop(taskId);
				}
				if (command.value === "kill") {
					if (!stoppable) return c.json({ error: "task can not be killed" }, 400);
					return c.json(
						{ error: "running tasks cannot be forcibly killed; use stop for cooperative cancellation" },
						409,
					);
				}
				return c.body(null, 204);
			})
			.get("/api/task/schedule/", ...admin, async (c) =>
				c.json((await tasks.schedules.list()).map((row) => representSchedule(row, timeZone))),
			)
			.get("/api/task/schedule/:task_name{[-a-zA-Z0-9_]+}/", ...admin, async (c) => {
				const row = await tasks.schedules.get(c.req.param("task_name"));
				return row ? c.json(representSchedule(row, timeZone)) : c.json(SCHEDULE_NOT_FOUND, 404);
			})
			.post("/api/task/schedule/:task_name{[-a-zA-Z0-9_]+}/", ...admin, async (c) => {
				const body = await readBody(c.req.raw);
				if ("status" in body) return c.json({ detail: body.detail }, body.status);
				if (!isDict(body.data)) {
					return c.json(
						{ non_field_errors: [`Invalid data. Expected a dictionary, but got ${pythonType(body.data)}.`] },
						400,
					);
				}
				const parsed = scheduleData(body.data);
				if ("errors" in parsed) return c.json(parsed.errors, 400);
				const { schedule, config } = parsed;
				const hasConfig = config !== undefined && Object.keys(config).length > 0;
				if (!schedule && !hasConfig) return c.json({ error: "expected schedule or config key" }, 400);

				const name = c.req.param("task_name");
				if (name === CHANNEL_CHECKS || !tasks.config(name)) return c.json(TASK_NAME_NOT_FOUND, 404);
				if (schedule === "auto" && !Object.hasOwn(DEFAULT_SCHEDULES, name)) {
					return c.json({ error: "task has no default schedule" }, 400);
				}
				if (schedule === undefined && !(await tasks.schedules.exists(name))) {
					return c.json({ error: "schedule not found" }, 404);
				}
				try {
					validateCron(schedule);
					validateConfig(name, config);
				} catch (error) {
					if (error instanceof ScheduleRuleError) return c.json({ error: error.message }, 400);
					throw error;
				}
				const row = await tasks.schedules.update(name, schedule, config);
				return c.json(representSchedule(row, timeZone));
			})
			.delete("/api/task/schedule/:task_name{[-a-zA-Z0-9_]+}/", ...admin, async (c) => {
				const removed = await tasks.schedules.remove(c.req.param("task_name"));
				return removed ? c.body(null, 204) : c.json(SCHEDULE_NOT_FOUND, 404);
			})
			.get("/api/notification/", requireAuth(authenticate), async (c) => {
				const values = c.req.queries("filter");
				const filter = choice(NOTIFICATION_FILTERS, values !== undefined, values?.at(-1), false);
				if ("errors" in filter) return c.json({ filter: filter.errors }, 400);
				return c.json(await tasks.notifications(filter.value, c.get("isAdmin")));
			})
	);
}
