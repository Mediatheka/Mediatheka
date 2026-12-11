import { Hono } from "hono";
import type { Database } from "../../shared/db/client.ts";
import { QueryDict } from "../../shared/lib/python.ts";
import { type AuthEnv, type Authenticate, requireAuth } from "../../shared/middleware/auth.ts";
import { methodNotAllowed } from "../../shared/middleware/method-not-allowed.ts";
import { parseBiggestQuery } from "./schema.ts";
import {
	biggestChannels,
	channelStats,
	downloadHistory,
	downloadStats,
	playlistStats,
	videoStats,
	watchStats,
} from "./service.ts";

export type StatsDeps = { database: Database };

const GET_ONLY = methodNotAllowed("GET, HEAD, OPTIONS");

/** /api/stats/ (stats/views.py): every signed-in account; timeZone is Django's TIME_ZONE, the TZ variable. */
export function statsRouter({
	database,
	authenticate,
	timeZone,
}: StatsDeps & { authenticate: Authenticate; timeZone: string }) {
	const { db } = database;
	const auth = requireAuth(authenticate);
	return new Hono<AuthEnv>()
		.get("/api/stats/video/", auth, async (c) => c.json(await videoStats(db, c.get("userId"))))
		.all("/api/stats/video/", auth, GET_ONLY)
		.get("/api/stats/channel/", auth, async (c) => c.json(await channelStats(db, c.get("userId"))))
		.all("/api/stats/channel/", auth, GET_ONLY)
		.get("/api/stats/playlist/", auth, async (c) => c.json(await playlistStats(db, c.get("userId"))))
		.all("/api/stats/playlist/", auth, GET_ONLY)
		.get("/api/stats/download/", auth, async (c) => c.json(await downloadStats(db, c.get("userId"), c.get("isAdmin"))))
		.all("/api/stats/download/", auth, GET_ONLY)
		.get("/api/stats/watch/", auth, async (c) => c.json(await watchStats(db, c.get("userId"))))
		.all("/api/stats/watch/", auth, GET_ONLY)
		.get("/api/stats/downloadhist/", auth, async (c) => {
			// Days before today, a week unless asked: the start page asks for two weeks, every day listed.
			const asked = c.req.query("days");
			const days = asked === undefined ? 7 : /^\d{1,2}$/.test(asked) ? Number(asked) : Number.NaN;
			if (!(days >= 1 && days <= 90)) return c.json({ days: ["Enter a whole number of days from 1 to 90."] }, 400);
			return c.json(await downloadHistory(db, c.get("userId"), timeZone, new Date(), days, asked !== undefined));
		})
		.all("/api/stats/downloadhist/", auth, GET_ONLY)
		.get("/api/stats/biggestchannels/", auth, async (c) => {
			const parsed = parseBiggestQuery(QueryDict.fromUrl(c.req.url));
			if (!parsed.ok) return c.json(parsed.errors, 400);
			return c.json(await biggestChannels(db, c.get("userId"), parsed.value));
		})
		.all("/api/stats/biggestchannels/", auth, GET_ONLY);
}
