import { Hono } from "hono";
import { readBody } from "../../shared/lib/request-body.ts";
import { type AuthEnv, type Authenticate, requireAdmin, requireAuth } from "../../shared/middleware/auth.ts";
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

/** /api/task/by-name/, /by-name/<name>/, /by-id/<id>/ (backend/task/views.py) and /api/notification/ (common/views.py). */
export function tasksRouter({ tasks, authenticate }: { tasks: TaskService; authenticate: Authenticate }) {
	const admin = [requireAuth(authenticate), requireAdmin] as const;
	// Django's slug path converter: other IDs and names never reach the task views.
	return new Hono<AuthEnv>()
		.get("/api/task/by-name/", ...admin, async (c) => c.json(await tasks.list()))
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
				return c.json({ error: "running tasks cannot be forcibly killed; use stop for cooperative cancellation" }, 409);
			}
			return c.body(null, 204);
		})
		.get("/api/notification/", requireAuth(authenticate), async (c) => {
			const values = c.req.queries("filter");
			const filter = choice(NOTIFICATION_FILTERS, values !== undefined, values?.at(-1), false);
			if ("errors" in filter) return c.json({ filter: filter.errors }, 400);
			return c.json(await tasks.notifications(filter.value, c.get("isAdmin")));
		});
}
