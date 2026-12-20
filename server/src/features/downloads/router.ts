import { type Context, Hono } from "hono";
import type { Database } from "../../shared/db/client.ts";
import type { TaskName } from "../../shared/jobs/index.ts";
import type { Json } from "../../shared/lib/drf-fields.ts";
import { PageWindowError, pageWindow } from "../../shared/lib/pagination.ts";
import { QueryDict } from "../../shared/lib/python.ts";
import { readBody } from "../../shared/lib/request-body.ts";
import { type AuthEnv, type Authenticate, requireAdmin, requireAuth } from "../../shared/middleware/auth.ts";
import { methodNotAllowed } from "../../shared/middleware/method-not-allowed.ts";
import { idPattern } from "../../shared/sources/index.ts";
import { pageSizeOf } from "../channels/service.ts";
import { finishedVideos } from "./runs.ts";
import {
	type DownloadList,
	type DownloadWire,
	type IgnoredSummary,
	parseAddList,
	parseAddQuery,
	parseBulkQuery,
	parseBulkUpdate,
	parseFilterQuery,
	parseIgnoredQuery,
	parseItemUpdate,
	parseListQuery,
	type StartedTask,
} from "./schema.ts";
import {
	deleteBulk,
	deleteDownload,
	downloadAggs,
	downloadWire,
	findDownload,
	ignoredSummary,
	listDownloads,
	updateBulk,
	updateStatus,
} from "./service.ts";
import {
	applyTitleFilter,
	filterTitles,
	TITLE_SEARCH_MAX,
	titleFilterConfirmation,
	titleFilterQuery,
} from "./title-filter.ts";
import { libraryMessage } from "./youtube-library.ts";

export type DownloadsDeps = {
	database: Database;
	/** Queues a task and returns its task ID (the job runner's enqueue). */
	enqueue: (name: TaskName, data: Record<string, unknown>) => Promise<string>;
	/** APP_MEDIA_DIR: applying a title filter deletes files there. Without it those routes are absent. */
	mediaDir?: string;
};

// Django's URL converters <slug:channel_id> and <slug:video_id>, with the source prefix of IDs that are not YouTube's.
const channelIdParam = () => `:channel_id{${idPattern()}}` as const;
const idParam = () => `:video_id{${idPattern()}}` as const;

const NOT_FOUND = { error: "Download item not found" } as const;

/** /api/download/: the download queue, administrators only (django:download/views.py). */
export function downloadsRouter({
	database,
	enqueue,
	mediaDir,
	authenticate,
}: DownloadsDeps & { authenticate: Authenticate }) {
	const CHANNEL_ID = channelIdParam();
	const ID = idParam();
	const auth = requireAuth(authenticate);
	const router = new Hono<AuthEnv>();
	// A title filter's workbench, for a channel's own filter and, without a channel, the global one of the
	// application settings. It lives here because applying a filter leaves ignore rows of the download queue.
	const titles = async (c: Context<AuthEnv>) => {
		const body = await readBody(c.req.raw);
		if ("status" in body) return c.json({ detail: body.detail }, body.status);
		const query = titleFilterQuery.safeParse(body.data);
		// Named apart from the other fields: the page shows this one at its search, not at the pattern.
		if (!query.success && query.error.issues.every((issue) => issue.path[0] === "search"))
			return c.json({ error: `Invalid search: at most ${TITLE_SEARCH_MAX} characters.` }, 400);
		if (!query.success)
			return c.json({ error: "pattern must be a string; search, page, only_matching and targets are optional" }, 400);
		try {
			return c.json(await filterTitles(database, c.req.param("channel_id"), query.data, c.req.raw.signal));
		} catch (error) {
			if (error instanceof SyntaxError) return c.json({ error: `Invalid pattern: ${error.message}` }, 400);
			throw error;
		}
	};
	const apply = (mediaDir: string) => async (c: Context<AuthEnv>) => {
		const body = await readBody(c.req.raw);
		if ("status" in body) return c.json({ detail: body.detail }, body.status);
		const confirmed = titleFilterConfirmation.safeParse(body.data);
		if (!confirmed.success)
			return c.json({ error: "Confirm the pattern and 1 to 1000 distinct videos with their titles." }, 400);
		const result = await applyTitleFilter(database, mediaDir, c.req.param("channel_id"), confirmed.data);
		if (result.ok) {
			return c.json({ deleted: result.deleted, ...(result.skipped.length ? { skipped: result.skipped } : {}) });
		}
		const { status, ok: _ok, ...error } = result;
		return c.json(error, status);
	};
	if (mediaDir !== undefined) {
		// Applying deletes files of APP_MEDIA_DIR; without it these routes are absent.
		router
			.post(`/api/channel/${CHANNEL_ID}/title-filter/apply/`, auth, requireAdmin, apply(mediaDir))
			.post("/api/title-filter/apply/", auth, requireAdmin, apply(mediaDir));
	}
	return (
		router
			.post(`/api/channel/${CHANNEL_ID}/title-filter/titles/`, auth, requireAdmin, titles)
			.post("/api/title-filter/titles/", auth, requireAdmin, titles)
			.get("/api/download/", auth, requireAdmin, async (c) => {
				const query = QueryDict.fromUrl(c.req.url);
				const parsed = parseListQuery(query);
				if (!parsed.ok) return c.json(parsed.errors, 400);
				let window: ReturnType<typeof pageWindow>;
				try {
					// A reason's group on the Ignored videos pages can hold more rows than Django's result window, and
					// each of them must stay reachable; every other list, the pending queue too, keeps the window.
					window = pageWindow(query, await pageSizeOf(database.db, c.get("userId")), {
						unbounded: parsed.value.filter === "ignore" && parsed.value.ignore_reason !== undefined,
					});
				} catch (error) {
					if (error instanceof PageWindowError) return c.json(error.body, 400);
					throw error;
				}
				const { rows, count } = await listDownloads(database, parsed.value, window);
				return c.json({ data: rows, paginate: window.finish(count) } satisfies DownloadList);
			})
			.post("/api/download/", auth, requireAdmin, async (c) => {
				const body = await readBody(c.req.raw);
				if ("status" in body) return c.json({ detail: body.detail }, body.status);
				const items = parseAddList(body.data as Json);
				if (!items.ok) return c.json(items.errors, 400);
				const flags = parseAddQuery(QueryDict.fromUrl(c.req.url));
				if (!flags.ok) return c.json(flags.errors, 400);
				const pending = items.value.filter((item) => item.status === "pending").map((item) => item.youtube_id);
				console.info(`Download queue addition requested: items=${pending.length}`);
				const library = items.value[0]?.library;
				const message = library && pending[0] ? await libraryMessage(database, pending[0], library.kind) : undefined;
				const taskId = await enqueue("extract_download", {
					youtube_ids: pending.join(" "),
					...(library ? { library } : {}),
					auto_start: flags.value.autostart ?? null,
					flat: flags.value.flat ?? false,
					force: flags.value.force ?? false,
				});
				return c.json({
					message: "add to queue task started",
					...(message ? { library_message: message } : {}),
					task_id: taskId,
					status: "PENDING",
				} satisfies StartedTask);
			})
			.patch("/api/download/", auth, requireAdmin, async (c) => {
				const body = await readBody(c.req.raw);
				if ("status" in body) return c.json({ detail: body.detail }, body.status);
				const update = parseBulkUpdate(body.data as Json);
				if (!update.ok) return c.json(update.errors, 400);
				const query = parseBulkQuery(QueryDict.fromUrl(c.req.url));
				if (!query.ok) return c.json(query.errors, 400);
				const newStatus = update.value.status;
				await updateBulk(
					database,
					{
						status: query.value.filter,
						channel: query.value.channel,
						vid_type: query.value.vid_type,
						error: query.value.error,
					},
					newStatus,
				);
				if (newStatus === "priority") await enqueue("download_pending", { auto_only: true });
				return c.body(null, 204);
			})
			.delete("/api/download/", auth, requireAdmin, async (c) => {
				const query = parseFilterQuery(QueryDict.fromUrl(c.req.url));
				if (!query.ok) return c.json(query.errors, 400);
				const { filter, channel, vid_type } = query.value;
				await deleteBulk(database, { status: filter, channel, vid_type });
				return c.body(null, 204);
			})
			.all("/api/download/", auth, requireAdmin, methodNotAllowed("GET, POST, PATCH, DELETE, HEAD, OPTIONS"))
			// Not in Django: every video of a download run in one answer, what it worked on in that order, then
			// what is still to come in queue order. Here rather than in the task routes because it reads the download and
			// video tables. "scheduled" names the next scheduled run.
			.get("/api/task/runs/:task_id{[-a-zA-Z0-9_]+}/videos/", auth, requireAdmin, async (c) => {
				const task = c.req.param("task_id");
				const pending = await listDownloads(database, { filter: "pending", error: null, channel_unknown: false, task });
				return c.json({ done: await finishedVideos(database, task), pending: pending.rows });
			})
			.get("/api/download/aggs/", auth, requireAdmin, async (c) => {
				const query = parseFilterQuery(QueryDict.fromUrl(c.req.url));
				if (!query.ok) return c.json(query.errors, 400);
				return c.json(await downloadAggs(database, query.value.filter));
			})
			.all("/api/download/aggs/", auth, requireAdmin, methodNotAllowed("GET, HEAD, OPTIONS"))
			.get("/api/download/ignored/", auth, requireAdmin, async (c) => {
				// Not in Django: the counts behind Settings → Downloads and a channel's Filter & Ignore tab.
				const query = parseIgnoredQuery(QueryDict.fromUrl(c.req.url));
				if (!query.ok) return c.json(query.errors, 400);
				const channel = query.value.channel_unknown ? "" : query.value.channel;
				return c.json((await ignoredSummary(database, channel, query.value.search)) satisfies IgnoredSummary);
			})
			.all("/api/download/ignored/", auth, requireAdmin, methodNotAllowed("GET, HEAD, OPTIONS"))
			.get(`/api/download/${ID}/`, auth, requireAdmin, async (c) => {
				const row = await findDownload(database, c.req.param("video_id"));
				if (!row) return c.json(NOT_FOUND, 404);
				return c.json(downloadWire(row) satisfies DownloadWire);
			})
			.post(`/api/download/${ID}/`, auth, requireAdmin, async (c) => {
				const videoId = c.req.param("video_id");
				const body = await readBody(c.req.raw);
				if ("status" in body) return c.json({ detail: body.detail }, body.status);
				const parsed = parseItemUpdate(body.data as Json);
				if (!parsed.ok) return c.json(parsed.errors, 400);
				const { status } = parsed.value;
				if (status === "ignore-force") {
					await enqueue("extract_download", { youtube_ids: videoId, status: "ignore" });
					return c.json({ status });
				}
				if (!(await findDownload(database, videoId))) return c.json(NOT_FOUND, 404);
				console.info(`${videoId}: change status to ${status}`);
				await updateStatus(database, videoId, status);
				if (status === "priority") await enqueue("download_pending", { auto_only: true });
				return c.json({ status });
			})
			.delete(`/api/download/${ID}/`, auth, requireAdmin, async (c) => {
				const videoId = c.req.param("video_id");
				console.info(`${videoId}: delete from queue`);
				await deleteDownload(database, videoId);
				return c.body(null, 204);
			})
			.all(`/api/download/${ID}/`, auth, requireAdmin, methodNotAllowed("GET, POST, DELETE, HEAD, OPTIONS"))
	);
}
