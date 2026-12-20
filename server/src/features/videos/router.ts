import { type Context, Hono } from "hono";
import type { Database } from "../../shared/db/client.ts";
import { PageWindowError, pageWindow } from "../../shared/lib/pagination.ts";
import { QueryDict, truthy } from "../../shared/lib/python.ts";
import { readBody } from "../../shared/lib/request-body.ts";
import { type ResolveChannel, UrlParseError } from "../../shared/lib/url-parser.ts";
import { type AuthEnv, type Authenticate, requireAdmin, requireAuth } from "../../shared/middleware/auth.ts";
import { methodNotAllowed } from "../../shared/middleware/method-not-allowed.ts";
import { idPattern, sponsorBlockKnows } from "../../shared/sources/index.ts";
import { pageSizeOf } from "../channels/index.ts";
import { getSettings } from "../settings/index.ts";
import { type ErrorBody, parseListQuery, parseProgressBody, parseWatchedBody, type VideoList } from "./schema.ts";
import {
	changeWatched,
	deleteProgress,
	deleteVideo,
	findVideoRecord,
	InvalidVideoType,
	listVideos,
	similarVideos,
	updateProgress,
	videoNav,
	videoWires,
	WatchTargetError,
} from "./service.ts";
import type { SponsorBlockLookup } from "./sponsorblock.ts";
import { isRecord } from "./wire.ts";

export type VideosDeps = {
	database: Database;
	/** APP_MEDIA_DIR: deleting a video removes its files there. */
	mediaDir: string;
	/** The live SponsorBlock lookup (createSponsorBlockLookup). */
	sponsorBlock: SponsorBlockLookup;
	/** Handle lookups when marking a channel watched by handle; without it such an ID is a 400. */
	resolveChannel?: ResolveChannel;
};

// Django's URL converter <slug:video_id>, with the source prefix of IDs that are not YouTube's.
const idParam = () => `:video_id{${idPattern()}}` as const;

const NOT_FOUND = { detail: "Not found." } as const;
const VIDEO_NOT_FOUND: ErrorBody = { error: "video not found" };
// django.views.decorators.cache.never_cache
const NEVER_CACHE = { "Cache-Control": "max-age=0, no-cache, no-store, must-revalidate, private" };

const unresolvable: ResolveChannel = async () => {
	throw new UrlParseError("channel handle lookup is not available");
};

function isForm(c: Context): boolean {
	const type = (c.req.header("Content-Type") ?? "").split(";")[0]?.trim().toLowerCase() ?? "";
	return type === "application/x-www-form-urlencoded" || type === "multipart/form-data";
}

export function videosRouter({
	database,
	mediaDir,
	sponsorBlock,
	resolveChannel = unresolvable,
	authenticate,
}: VideosDeps & { authenticate: Authenticate }) {
	const { db } = database;
	const auth = requireAuth(authenticate);
	const ID = idParam();

	return (
		new Hono<AuthEnv>()
			.get("/api/video/", auth, async (c) => {
				const query = QueryDict.fromUrl(c.req.url);
				const parsed = parseListQuery(query);
				if (!parsed.ok) return c.json(parsed.errors, 400);
				const userId = c.get("userId");
				let window: ReturnType<typeof pageWindow>;
				try {
					// Full library browsing keeps the configured page size and the account's existing filters.
					window = pageWindow(query, await pageSizeOf(db, userId), { unbounded: query.get("pagination") === "full" });
				} catch (error) {
					if (error instanceof PageWindowError) return c.json(error.body, 400);
					throw error;
				}
				let found: Awaited<ReturnType<typeof listVideos>>;
				try {
					found = await listVideos(database, userId, parsed.value, window);
				} catch (error) {
					if (error instanceof InvalidVideoType) return c.json({ type: [error.message] }, 400);
					throw error;
				}
				return c.json({
					data: await videoWires(database, userId, found.records, { progress: true }),
					paginate: window.finish(found.count),
				} satisfies VideoList);
			})
			.all("/api/video/", auth, methodNotAllowed("GET, HEAD, OPTIONS"))
			.get(`/api/video/${ID}/`, auth, async (c) => {
				const record = await findVideoRecord(db, c.req.param("video_id"));
				if (!record) return c.json(VIDEO_NOT_FOUND, 404);
				const [wire] = await videoWires(database, c.get("userId"), [record], { progress: true });
				return c.json(wire);
			})
			.delete(`/api/video/${ID}/`, auth, requireAdmin, async (c) => {
				if (!(await deleteVideo(database, mediaDir, c.req.param("video_id")))) return c.json(VIDEO_NOT_FOUND, 404);
				return c.body(null, 204);
			})
			// AdminWriteOnly: other methods need an administrator before they are refused.
			.all(`/api/video/${ID}/`, auth, requireAdmin, methodNotAllowed("GET, DELETE, HEAD, OPTIONS"))
			.get(`/api/video/${ID}/nav/`, auth, async (c) => {
				const nav = await videoNav(db, c.req.param("video_id"));
				return nav ? c.json(nav) : c.json(VIDEO_NOT_FOUND, 404);
			})
			.all(`/api/video/${ID}/nav/`, auth, methodNotAllowed("GET, HEAD, OPTIONS"))
			.post(`/api/video/${ID}/progress/`, auth, async (c) => {
				const body = await readBody(c.req.raw);
				if ("status" in body) return c.json({ detail: body.detail }, body.status);
				const parsed = parseProgressBody(body.data);
				if (!parsed.ok) return c.json(parsed.errors, 400);
				const player = await updateProgress(
					database,
					resolveChannel,
					c.get("userId"),
					c.req.param("video_id"),
					parsed.value.position,
				);
				return player ? c.json(player) : c.json(VIDEO_NOT_FOUND, 404);
			})
			.delete(`/api/video/${ID}/progress/`, auth, async (c) => {
				await deleteProgress(database, c.get("userId"), c.req.param("video_id"));
				return c.body(null, 204);
			})
			.all(`/api/video/${ID}/progress/`, auth, methodNotAllowed("POST, DELETE, OPTIONS"))
			.get(`/api/video/${ID}/similar/`, auth, async (c) => {
				const records = await similarVideos(db, c.req.param("video_id"));
				if (!records) return c.json(NOT_FOUND, 404);
				return c.json(await videoWires(database, c.get("userId"), records));
			})
			.all(`/api/video/${ID}/similar/`, auth, methodNotAllowed("GET, HEAD, OPTIONS"))
			.get(`/api/video/${ID}/sponsorblock/`, auth, async (c) => {
				const videoId = c.req.param("video_id");
				const record = await findVideoRecord(db, videoId);
				if (!record) return c.json(NOT_FOUND, 404, NEVER_CACHE);
				const overrides = record.channel.overrides;
				// An explicit channel setting wins over the global default.
				let enabled = isRecord(overrides) ? overrides.integrate_sponsorblock : undefined;
				if (enabled === undefined || enabled === null) {
					const { downloads } = (await getSettings(database)) as unknown as Record<string, unknown>;
					if (!isRecord(downloads)) throw new Error("app_settings has no downloads section");
					enabled = downloads.integrate_sponsorblock;
				}
				// SponsorBlock is asked only about videos of a source it knows; another source's ID never leaves here.
				if (!truthy(enabled) || !sponsorBlockKnows(videoId)) return c.body(null, 204, NEVER_CACHE);
				const result = await sponsorBlock(videoId);
				return result ? c.json(result, 200, NEVER_CACHE) : c.body(null, 204, NEVER_CACHE);
			})
			.all(`/api/video/${ID}/sponsorblock/`, auth, methodNotAllowed("GET, HEAD, OPTIONS"))
			.post("/api/watched/", auth, async (c) => {
				const form = isForm(c);
				const body = await readBody(c.req.raw);
				if ("status" in body) return c.json({ detail: body.detail }, body.status);
				const parsed = parseWatchedBody(body.data, form);
				if (!parsed.ok) return c.json(parsed.errors, 400);
				try {
					await changeWatched(database, resolveChannel, {
						youtubeId: parsed.value.id,
						isWatched: parsed.value.is_watched,
						userId: c.get("userId"),
					});
				} catch (error) {
					// Clients such as the Jellyfin plugin sync items the archive no longer has: a 400, not a 500.
					if (error instanceof WatchTargetError) return c.json({ error: error.message } satisfies ErrorBody, 400);
					throw error;
				}
				return c.json(parsed.value);
			})
			.all("/api/watched/", auth, methodNotAllowed("POST, OPTIONS"))
	);
}
