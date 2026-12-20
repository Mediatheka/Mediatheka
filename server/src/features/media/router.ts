import { sql } from "drizzle-orm";
import { type Context, Hono } from "hono";
import { createMiddleware } from "hono/factory";
import type { Database } from "../../shared/db/client.ts";
import { type AuthEnv, type Authenticate, requireAuth } from "../../shared/middleware/auth.ts";
import { idPattern } from "../../shared/sources/index.ts";
import { type Storage, StorageKeyError } from "../../shared/storage/index.ts";
import { mediaFile, validateMediaIds } from "../../shared/storage/storage.ts";
import { fileRangeStream } from "./file-stream.ts";
import { parseRange } from "./range.ts";

export type MediaDeps = {
	database: Database;
	storage: Storage;
	authenticate: Authenticate;
	/** DISABLE_STATIC_AUTH: every /media/ route is public. */
	staticAuthDisabled: boolean;
};

// Django's <slug:...> converter; paths it does not match never reach the views (404 before auth). Channel and video
// IDs of a source other than YouTube add their source's prefix (shared/sources).
const SLUG = "[-a-zA-Z0-9_]+";
function routes() {
	const ID = idPattern();
	return {
		stream: `/media/stream/:channel{${ID}}/:file{${ID}\\.mp4}`,
		subtitle: `/media/subtitle/:channel{${ID}}/:file{${ID}\\.${SLUG}\\.vtt}`,
		videoThumb: `/media/thumb/video/:file{${ID}\\.jpg}`,
		channelArt: `/media/thumb/channel/:channel{${ID}}/:file{${SLUG}\\.jpg}`,
		playlistThumb: `/media/thumb/playlist/:file{${SLUG}\\.jpg}`,
	} as const;
}

// StaticAuthBaseView allows only the safe methods; DRF answers the rest 405 after authentication.
const UNSAFE_METHODS = ["POST", "PUT", "PATCH", "DELETE"];

/** "<stem>.<ext>" without its extension; the route pattern already guarantees the shape. */
const stem = (file: string) => file.slice(0, file.lastIndexOf("."));

const notFound = (c: Context) => c.json({ error: "file not found" }, 404);

// c.body takes a stream or null, not their union.
const send = (
	c: Context,
	body: ReadableStream<Uint8Array> | null,
	status: 200 | 206,
	headers: Record<string, string>,
) => (body ? c.body(body, status, headers) : c.body(null, status, headers));

/**
 * The /media/ routes as common/views_static.py serves them: MP4 with one byte range, subtitles and artwork,
 * each read from disk in chunks. Session or token unless DISABLE_STATIC_AUTH.
 */
export function mediaRouter({ database, storage, authenticate, staticAuthDisabled }: MediaDeps) {
	const cacheControl = staticAuthDisabled ? "public, max-age=3600" : "private, max-age=3600";
	// Per route, not per prefix: a path the routes do not match stays a 404 for everyone, as in Django.
	const auth = staticAuthDisabled ? createMiddleware<AuthEnv>((_c, next) => next()) : requireAuth(authenticate);
	const app = new Hono<AuthEnv>();
	const ROUTES = routes();

	// Resolves a path through storage; an invalid identifier is Django's 400 with its message.
	const resolve = (c: Context, build: () => string): string | Response => {
		try {
			return build();
		} catch (error) {
			if (error instanceof StorageKeyError) return c.json({ error: error.message }, 400);
			throw error;
		}
	};

	// A whole small file (subtitle or artwork) with Cache-Control, streamed all the same.
	const serveFile = async (c: Context, build: () => string, contentType: string) => {
		const path = resolve(c, build);
		if (path instanceof Response) return path;
		const file = await storage.stat(path);
		if (!file) return notFound(c);
		const headers = {
			"Content-Type": contentType,
			"Content-Length": String(file.size),
			"Cache-Control": cacheControl,
		};
		const body = c.req.method === "HEAD" || file.size === 0 ? null : fileRangeStream(path, 0, file.size - 1);
		return send(c, body, 200, headers);
	};

	// Keep the public identity stable even if the stored filename changes.
	async function archived(c: Context, video: string, lang?: string) {
		const channel = c.req.param("channel") as string;
		try {
			validateMediaIds(channel, video, lang);
		} catch (error) {
			if (error instanceof StorageKeyError) return c.json({ error: error.message }, 400);
			throw error;
		}
		const [row] = await database.rows(
			sql`SELECT media_url,metadata->'subtitles' AS tracks FROM video WHERE id=${video} AND channel_id=${channel}`,
		);
		if (!row) return notFound(c);
		const stored =
			lang === undefined
				? row.media_url
				: Array.isArray(row.tracks)
					? row.tracks.find((track) => track?.lang === lang)?.media_url
					: null;
		return typeof stored === "string" ? mediaFile(storage.mediaDir, stored) : notFound(c);
	}

	app.get(ROUTES.stream, auth, async (c) => {
		const path = await archived(c, stem(c.req.param("file")));
		if (path instanceof Response) return path;
		const file = await storage.stat(path);
		if (!file) return notFound(c);

		const headers: Record<string, string> = { "Content-Type": "video/mp4", "Accept-Ranges": "bytes" };
		// RangedFileResponse reads Range only on GET and ignores it whenever If-Range is present.
		const header = c.req.method === "GET" && !c.req.header("If-Range") ? c.req.header("Range") : undefined;
		const range = parseRange(header, file.size);
		if (range === "unsatisfiable") {
			return c.body(null, 416, { ...headers, "Content-Range": `bytes */${file.size}`, "Content-Length": "0" });
		}
		const { start, end } = range ?? { start: 0, end: file.size - 1 };
		const length = Math.max(0, end - start + 1);
		headers["Content-Length"] = String(length);
		if (range) headers["Content-Range"] = `bytes ${start}-${end}/${file.size}`;
		const body = c.req.method === "HEAD" || length === 0 ? null : fileRangeStream(path, start, end);
		return send(c, body, range ? 206 : 200, headers);
	});

	app.get(ROUTES.subtitle, auth, async (c) => {
		// The language follows the last dot: a video ID may hold its source's.
		const name = stem(c.req.param("file"));
		const video = stem(name);
		const lang = name.slice(video.length + 1);
		const path = await archived(c, video, lang);
		if (path instanceof Response) return path;
		return serveFile(c, () => path, "text/vtt");
	});
	app.get(ROUTES.videoThumb, auth, (c) =>
		serveFile(c, () => storage.cachePath({ kind: "video-thumb", videoId: stem(c.req.param("file")) }), "image/jpeg"),
	);
	app.get(ROUTES.channelArt, auth, (c) =>
		serveFile(
			c,
			() =>
				storage.cachePath({
					kind: "channel-art",
					channelId: c.req.param("channel"),
					artType: stem(c.req.param("file")),
				}),
			"image/jpeg",
		),
	);
	app.get(ROUTES.playlistThumb, auth, (c) =>
		serveFile(
			c,
			() => storage.cachePath({ kind: "playlist-thumb", playlistId: stem(c.req.param("file")) }),
			"image/jpeg",
		),
	);

	app.on(UNSAFE_METHODS, Object.values(ROUTES), auth, (c) =>
		c.json({ detail: `Method "${c.req.method}" not allowed.` }, 405, { Allow: "GET, HEAD, OPTIONS" }),
	);
	return app;
}
