import { Hono } from "hono";
import type { Database } from "../../shared/db/client.ts";
import type { TaskName, TaskQueue } from "../../shared/jobs/index.ts";
import { booleanField, FieldError, type Json } from "../../shared/lib/drf-fields.ts";
import { QueryDict } from "../../shared/lib/python.ts";
import { readBody } from "../../shared/lib/request-body.ts";
import { type AuthEnv, type Authenticate, requireAdmin, requireAuth } from "../../shared/middleware/auth.ts";
import { methodNotAllowed } from "../../shared/middleware/method-not-allowed.ts";
import { reindexProgress } from "./refresh.ts";
import { parseRefreshAdd, parseRefreshQuery } from "./schema.ts";

export type RefreshRouterDeps = {
	database: Database;
	/** Queues a task and returns its task ID (the job runner's enqueue). */
	enqueue: (name: TaskName, data: Record<string, unknown>) => Promise<string>;
};

const FORM_TYPES = new Set(["application/x-www-form-urlencoded", "multipart/form-data"]);

/** DRF's HTML input keeps every value of a repeated key; ListField reads them as its list (QueryDict.getlist). */
async function formLists(request: Request): Promise<Record<string, Json> | null> {
	const mediaType = (request.headers.get("Content-Type") ?? "").split(";")[0]?.trim().toLowerCase() ?? "";
	if (!FORM_TYPES.has(mediaType)) return null;
	try {
		const form =
			mediaType === "multipart/form-data" ? await request.formData() : new URLSearchParams(await request.text());
		const lists: Record<string, Json> = {};
		for (const [key, value] of form) {
			if (typeof value !== "string") continue;
			const list = lists[key];
			if (Array.isArray(list)) list.push(value);
			else lists[key] = [value];
		}
		return lists;
	} catch {
		return null;
	}
}

/** /api/refresh/ of common/views.py RefreshView, administrators only: queue progress and manual refreshes. */
export function refreshRouter({ database, enqueue, authenticate }: RefreshRouterDeps & { authenticate: Authenticate }) {
	const auth = requireAuth(authenticate);
	return new Hono<AuthEnv>()
		.get("/api/refresh/", auth, requireAdmin, async (c) => {
			const query = parseRefreshQuery(QueryDict.fromUrl(c.req.url));
			if (!query.ok) return c.json(query.errors, 400);
			const { type, id } = query.value;
			if (id && !type) return c.json({ error: "specified id also needs type" }, 400);
			return c.json(await reindexProgress(database, type ?? null, id ?? null));
		})
		.post("/api/refresh/", auth, requireAdmin, async (c) => {
			if (QueryDict.fromUrl(c.req.url).has("extract_videos")) {
				return c.json({ error: "Video refresh was retired." }, 400);
			}
			const form = await formLists(c.req.raw.clone());
			const body = await readBody(c.req.raw);
			if ("status" in body) return c.json({ detail: body.detail }, body.status);
			const parsed = parseRefreshAdd(form ?? (body.data as Json));
			if (!parsed.ok) return c.json(parsed.errors, 400);
			const taskId = await enqueue("check_reindex", { data: parsed.value });
			return c.json({ message: "refresh task started", task_id: taskId, status: "PENDING" });
		})
		.all("/api/refresh/", auth, requireAdmin, methodNotAllowed("GET, POST, HEAD, OPTIONS"));
}
export type FilesystemRouterDeps = {
	/** Starts rescan_filesystem and manual_import. */
	queue: Pick<TaskQueue, "enqueue">;
};

const PATHS = {
	rescan_filesystem: "/api/appsettings/rescan-filesystem/",
	manual_import: "/api/appsettings/manual-import/",
} as const;

function pythonType(value: unknown): string {
	if (Array.isArray(value)) return "list";
	if (value === null) return "NoneType";
	if (typeof value === "string") return "str";
	if (typeof value === "boolean") return "bool";
	if (typeof value === "number") return Number.isInteger(value) ? "int" : "float";
	return "dict";
}

/**
 * RescanFileSystem and ManualImportView of appsettings/views.py, AdminOnly: validate { ignore_error } as
 * RescanFileSystemConfig and ManualImportConfig do, start the task, answer AsyncTaskResponseSerializer's fields.
 */
export function filesystemRouter({ queue, authenticate }: FilesystemRouterDeps & { authenticate: Authenticate }) {
	const admin = [requireAuth(authenticate), requireAdmin] as const;
	const app = new Hono<AuthEnv>();
	for (const [task, path] of Object.entries(PATHS) as [keyof typeof PATHS, string][]) {
		app.post(path, ...admin, async (c) => {
			const body = await readBody(c.req.raw);
			if ("status" in body) return c.json({ detail: body.detail }, body.status);
			const data = body.data;
			if (typeof data !== "object" || data === null || Array.isArray(data)) {
				return c.json({ non_field_errors: [`Invalid data. Expected a dictionary, but got ${pythonType(data)}.`] }, 400);
			}
			const fields = data as Record<string, Json>;
			// Form data leaves an unchecked box out: DRF's BooleanField reads that as false.
			const form = /^(application\/x-www-form-urlencoded|multipart\/form-data)/i.test(
				c.req.header("Content-Type") ?? "",
			);
			let ignoreError: boolean;
			if (!Object.hasOwn(fields, "ignore_error")) {
				if (!form) return c.json({ ignore_error: ["This field is required."] }, 400);
				ignoreError = false;
			} else if (fields.ignore_error === null) {
				return c.json({ ignore_error: ["This field may not be null."] }, 400);
			} else {
				try {
					ignoreError = booleanField().parse(fields.ignore_error as Exclude<Json, null>);
				} catch (error) {
					if (!(error instanceof FieldError)) throw error;
					return c.json({ ignore_error: [error.message] }, 400);
				}
			}
			const taskId = await queue.enqueue(task, { ignore_error: ignoreError });
			return c.json({ task_id: taskId, status: "PENDING" });
		});
		app.on(["GET", "PUT", "PATCH", "DELETE"], path, ...admin, methodNotAllowed("POST, OPTIONS"));
	}
	return app;
}
