import { type Context, Hono } from "hono";
import { createMiddleware } from "hono/factory";
import type { TaskQueue } from "../../shared/jobs/index.ts";
import { type AuthEnv, type Authenticate, requireAdmin, requireAuth } from "../../shared/middleware/auth.ts";
import { methodNotAllowed } from "../../shared/middleware/method-not-allowed.ts";
import { djangoNotFound } from "../../shared/middleware/not-found.ts";
import { fileRangeStream } from "../media/index.ts";
import type { Backups } from "./service.ts";

export type BackupsDeps = {
	backups: Pick<Backups, "list" | "describe" | "open" | "remove">;
	/** Starts run_backup. */
	queue: Pick<TaskQueue, "enqueue">;
};

// Django's <str:filename> matches no slash; Hono matches the raw path, where an encoded slash stays %2F.
const FILE = ":filename{[^/]+}";
const PATHS = {
	list: "/api/appsettings/backup/",
	detail: `/api/appsettings/backup/${FILE}/`,
	download: `/api/appsettings/backup/${FILE}/download/`,
} as const;

const NOT_FOUND = { error: "file not found" };

// The HTTP contract records this text (contract/cases/60-mutations.json); it names the server's offline restore.
const RESTORE_DISABLED = {
	error:
		"Online restore is disabled. Stop the web process and every worker, then run bun src/index.ts restore " +
		"<filename> --target-database <database> --quiesced. See docs/postgresql-backup.md.",
};

const filename = (c: Context) => c.req.param("filename") ?? "";

// Django decodes the path before resolving, so an encoded slash in the name matches no route: its HTML 404 comes
// before authentication.
const resolvable = createMiddleware<AuthEnv>(async (c, next) =>
	filename(c).includes("/") ? djangoNotFound(c) : next(),
);

/**
 * The backup routes of appsettings/views.py, all AdminOnly: list and start, read, the disabled web restore,
 * delete, and the streamed download a browser checks with HEAD first.
 */
export function backupsRouter({ backups, queue, authenticate }: BackupsDeps & { authenticate: Authenticate }) {
	const admin = [requireAuth(authenticate), requireAdmin] as const;
	const fileAdmin = [resolvable, ...admin] as const;
	return new Hono<AuthEnv>()
		.get(PATHS.list, ...admin, async (c) => c.json(await backups.list()))
		.post(PATHS.list, ...admin, async (c) => {
			// TaskCommand().start("run_backup") without arguments: the task's reason defaults to "auto".
			const taskId = await queue.enqueue("run_backup", {});
			return c.json({ message: "backup task started", task_id: taskId });
		})
		.on(["PUT", "PATCH", "DELETE"], PATHS.list, ...admin, methodNotAllowed("GET, POST, HEAD, OPTIONS"))
		.get(PATHS.download, ...fileAdmin, async (c) => {
			const name = filename(c);
			const headers = (size: number) => ({
				"Content-Type": "application/octet-stream",
				"Content-Length": String(size),
				"Content-Disposition": `attachment; filename="${name}"`,
			});
			// Hono routes HEAD here and drops the body; HEAD only describes, so no file is opened for it.
			if (c.req.method === "HEAD") {
				const file = await backups.describe(name);
				return file ? c.body(null, 200, headers(file.file_size)) : c.json(NOT_FOUND, 404);
			}
			// The body streams from the handle that was checked, so a file swapped in afterwards is never served.
			const found = await backups.open(name);
			if (!found) return c.json(NOT_FOUND, 404);
			const { file, opened } = found;
			if (file.file_size === 0) {
				await opened.handle.close();
				return c.body(null, 200, headers(0));
			}
			return c.body(fileRangeStream(opened.handle, 0, file.file_size - 1), 200, headers(file.file_size));
		})
		.on(["POST", "PUT", "PATCH", "DELETE"], PATHS.download, ...fileAdmin, methodNotAllowed("GET, HEAD, OPTIONS"))
		.get(PATHS.detail, ...fileAdmin, async (c) => {
			const file = await backups.describe(filename(c));
			return file ? c.json(file) : c.json(NOT_FOUND, 404);
		})
		.post(PATHS.detail, ...fileAdmin, (c) => c.json(RESTORE_DISABLED, 409))
		.delete(PATHS.detail, ...fileAdmin, async (c) => {
			return (await backups.remove(filename(c))) ? c.body(null, 204) : c.json(NOT_FOUND, 404);
		})
		.on(["PUT", "PATCH"], PATHS.detail, ...fileAdmin, methodNotAllowed("GET, POST, DELETE, HEAD, OPTIONS"));
}
