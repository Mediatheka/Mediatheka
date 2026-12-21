import { type Context, Hono } from "hono";
import { createMiddleware } from "hono/factory";
import type { Database } from "../../shared/db/client.ts";
import type { TaskQueue } from "../../shared/jobs/index.ts";
import type { Json } from "../../shared/lib/drf-fields.ts";
import { isHtmlInput as isHtmlContentType } from "../../shared/lib/drf-serializer.ts";
import { PageWindowError, pageWindow } from "../../shared/lib/pagination.ts";
import { QueryDict, split } from "../../shared/lib/python.ts";
import { readBody } from "../../shared/lib/request-body.ts";
import { type AuthEnv, type Authenticate, requireAdmin, requireAuth } from "../../shared/middleware/auth.ts";
import { variantSeasonRefusal } from "../../shared/sources/index.ts";
import type { Storage } from "../../shared/storage/index.ts";
import { readUserConfig } from "../users/index.ts";
import { startedVideos } from "../videos/index.ts";
import {
	type ErrorBody,
	type PlaylistList,
	parseBulkAdd,
	parseCustomAction,
	parseCustomCreate,
	parseDeleteQuery,
	parseListQuery,
	parseSingleUpdate,
	type StartedTask,
} from "./schema.ts";
import {
	createCustomPlaylist,
	deletePlaylist,
	editCustomPlaylist,
	keepPlaylistArt,
	listPlaylists,
	loadPlaylist,
	type PlaylistArt,
	updatePlaylist,
} from "./service.ts";
import { presentedWire, rawWire } from "./wire.ts";

export type PlaylistsDeps = {
	database: Database;
	/** Media and cache files: deleting with videos removes media files; thumbnails are looked up in the cache. */
	storage: Storage;
	/** Starts subscribe_to when a playlist is subscribed. */
	queue: Pick<TaskQueue, "enqueue">;
	/** Playlist artwork rendering (download processing/archive maintenance); keeps the artwork file as it is by default. */
	art?: PlaylistArt;
};

// Django's URL converter <slug:playlist_id>; custom/ resolves before the detail route.
const ID = ":playlist_id{[-a-zA-Z0-9_]+}";
const DETAIL_ID = ":playlist_id{(?!custom$)[-a-zA-Z0-9_]+}";

const NOT_FOUND = { error: "playlist not found" } satisfies ErrorBody;
const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

/** DRF's AdminWriteOnly after requireAuth: reads for every account, writes for administrators. */
const adminWriteOnly = createMiddleware<AuthEnv>(async (c, next) =>
	SAFE_METHODS.has(c.req.method) ? next() : requireAdmin(c, next),
);

/** DRF's answer to a method the view lacks, after the permission check. */
function methodNotAllowed(allow: string) {
	return (c: Context) => c.json({ detail: `Method "${c.req.method}" not allowed.` }, 405, { Allow: allow });
}

// DRF reads form bodies through QueryDict, where missing booleans and "" of optional fields differ from JSON.
const isHtmlInput = (c: Context) => isHtmlContentType(c.req.header("Content-Type"));

/** request.data of DRF, or its parse error. */
async function requestData(c: Context): Promise<{ data: Json } | { response: Response }> {
	const body = await readBody(c.req.raw);
	if ("status" in body) return { response: c.json({ detail: body.detail }, body.status) };
	return { data: body.data as Json };
}

export function playlistsRouter({
	database,
	storage,
	queue,
	art = keepPlaylistArt,
	authenticate,
}: PlaylistsDeps & { authenticate: Authenticate }) {
	const { db } = database;
	const auth = requireAuth(authenticate);

	const subscribeTo = (urlStr: string, accountId: number) =>
		queue.enqueue("subscribe_to", { url_str: urlStr, expected_type: "playlist", account_id: accountId });

	return new Hono<AuthEnv>()
		.get("/api/playlist/", auth, async (c) => {
			const query = QueryDict.fromUrl(c.req.url);
			const parsed = parseListQuery(query);
			if (!parsed.ok) return c.json(parsed.errors, 400);
			const userId = c.get("userId");
			let window: ReturnType<typeof pageWindow>;
			try {
				window = pageWindow(query, (await readUserConfig(database, userId)).page_size);
			} catch (error) {
				if (error instanceof PageWindowError) return c.json(error.body, 400);
				throw error;
			}
			const started =
				query.get("progress") === "true" || parsed.value.status ? await startedVideos(database, userId) : undefined;
			const { data, count, states } = await listPlaylists(db, { userId, started, ...parsed.value }, window);
			return c.json({
				data: await Promise.all(
					data.map(async (item, i) => ({
						...(await presentedWire(item, storage)),
						...(started ? { progress_status: states[i] } : {}),
					})),
				),
				paginate: window.finish(count),
			} satisfies PlaylistList);
		})
		.post("/api/playlist/", auth, requireAdmin, async (c) => {
			const body = await requestData(c);
			if ("response" in body) return body.response;
			const parsed = parseBulkAdd(body.data, { html: isHtmlInput(c) });
			if (!parsed.ok) return c.json(parsed.errors, 400);
			if (!parsed.value.length) return c.json({ error: "nothing to subscribe" } satisfies ErrorBody, 400);
			const input = parsed.value.join(" ");
			const refusal = variantSeasonRefusal(split(input));
			if (refusal) return c.json({ error: refusal } satisfies ErrorBody, 400);
			const taskId = await subscribeTo(input, c.get("userId"));
			return c.json({
				message: "playlist subscribe task started",
				task_id: taskId,
				status: "PENDING",
			} satisfies StartedTask);
		})
		.all("/api/playlist/", auth, adminWriteOnly, methodNotAllowed("GET, POST, HEAD, OPTIONS"))
		.post("/api/playlist/custom/", auth, requireAdmin, async (c) => {
			const body = await requestData(c);
			if ("response" in body) return body.response;
			const parsed = parseCustomCreate(body.data, { html: isHtmlInput(c) });
			if (!parsed.ok) return c.json(parsed.errors, 400);
			return c.json(rawWire(await createCustomPlaylist(database, art, parsed.value.playlist_name)));
		})
		.all("/api/playlist/custom/", auth, adminWriteOnly, methodNotAllowed("POST, OPTIONS"))
		.post(`/api/playlist/custom/${ID}/`, auth, requireAdmin, async (c) => {
			const body = await requestData(c);
			if ("response" in body) return body.response;
			const parsed = parseCustomAction(body.data, { html: isHtmlInput(c) });
			if (!parsed.ok) return c.json(parsed.errors, 400);
			const playlistId = c.req.param("playlist_id");
			const found = await loadPlaylist(db, playlistId);
			if (!found) return c.json(NOT_FOUND, 404);
			if (found.type !== "custom") {
				return c.json({ error: `playlist with ID ${playlistId} is not custom` } satisfies ErrorBody, 400);
			}
			const { action, video_id: videoId } = parsed.value;
			const userId = c.get("userId");
			// Only moves read the setting, as UserConfig does in the view.
			const hideWatched = action !== "create" && Boolean((await readUserConfig(database, userId)).hide_watched);
			const edited = await editCustomPlaylist(database, art, playlistId, { action, videoId, userId, hideWatched });
			if (!edited) return c.json({ error: `failed to add video ${videoId} to playlist` } satisfies ErrorBody, 400);
			return c.json(rawWire(edited));
		})
		.all(`/api/playlist/custom/${ID}/`, auth, adminWriteOnly, methodNotAllowed("POST, OPTIONS"))
		.get(`/api/playlist/${DETAIL_ID}/`, auth, async (c) => {
			const found = await loadPlaylist(db, c.req.param("playlist_id"));
			if (!found) return c.json(NOT_FOUND, 404);
			return c.json(await presentedWire(found, storage));
		})
		.post(`/api/playlist/${DETAIL_ID}/`, auth, requireAdmin, async (c) => {
			const body = await requestData(c);
			if ("response" in body) return body.response;
			const parsed = parseSingleUpdate(body.data, { html: isHtmlInput(c) });
			if (!parsed.ok) return c.json(parsed.errors, 400);
			const playlistId = c.req.param("playlist_id");
			const found = await loadPlaylist(db, playlistId);
			if (!found) return c.json(NOT_FOUND, 404);
			if (found.type === "custom") {
				return c.json({ error: `playlist with ID ${playlistId} is custom` } satisfies ErrorBody, 400);
			}
			const { playlist_subscribed: subscribed, playlist_sort_order: sortOrder } = parsed.value;
			let updated: Awaited<ReturnType<typeof updatePlaylist>> | undefined;
			if (subscribed !== undefined) {
				updated = await updatePlaylist(database, playlistId, { subscribed });
				// Queue the whole playlist now, not at the next scan.
				if (subscribed && !found.subscribed) await subscribeTo(playlistId, c.get("userId"));
			}
			if (sortOrder) updated = await updatePlaylist(database, playlistId, { sortOrder });
			if (!updated) {
				return c.json({ error: "expect playlist_subscribed or playlist_sort_order" } satisfies ErrorBody, 400);
			}
			return c.json(rawWire(updated));
		})
		.delete(`/api/playlist/${DETAIL_ID}/`, auth, requireAdmin, async (c) => {
			const parsed = parseDeleteQuery(QueryDict.fromUrl(c.req.url));
			if (!parsed.ok) return c.json(parsed.errors, 400);
			await deletePlaylist(database, storage.mediaDir, c.req.param("playlist_id"), parsed.value.delete_videos);
			return c.body(null, 204);
		})
		.all(`/api/playlist/${DETAIL_ID}/`, auth, adminWriteOnly, methodNotAllowed("GET, POST, DELETE, HEAD, OPTIONS"));
}
