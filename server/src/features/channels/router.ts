import { Hono } from "hono";
import type { Database } from "../../shared/db/client.ts";
import { PageWindowError, pageWindow } from "../../shared/lib/pagination.ts";
import { QueryDict } from "../../shared/lib/python.ts";
import { type ResolveChannel, UrlParseError } from "../../shared/lib/url-parser.ts";
import { type AuthEnv, type Authenticate, requireAdmin, requireAuth } from "../../shared/middleware/auth.ts";
import { methodNotAllowed } from "../../shared/middleware/method-not-allowed.ts";
import { idPattern, parseLinks } from "../../shared/sources/index.ts";
import { StorageKeyError } from "../../shared/storage/storage.ts";
import {
	type ChannelList,
	type DiscoverList,
	type ErrorBody,
	type FollowAllSummary,
	type FollowState,
	type ListQuery,
	parseChannelKinds,
	parseListQuery,
	parseSearchQuery,
} from "./schema.ts";
import {
	channelAggs,
	channelNav,
	channelWires,
	countUnfollowed,
	deleteChannel,
	findChannel,
	follow,
	followAll,
	listChannels,
	pageSizeOf,
	unfollow,
} from "./service.ts";

export type ChannelsDeps = {
	database: Database;
	/** APP_MEDIA_DIR: deleting a channel removes its folder there. */
	mediaDir: string;
	/** Handle and custom URL lookups of channel search; without it such a query finds no channel. */
	resolveChannel?: ResolveChannel;
};

// Django's URL converter <slug:channel_id>, with the source prefix of IDs that are not YouTube's.
const idParam = () => `:channel_id{${idPattern()}}` as const;

// Django resolves these paths before <slug:channel_id>/, so the detail route leaves them to their owners.
const detailIdParam = () =>
	`:channel_id{(?!(?:search|discover|follow-all|subscribe-all|request)/?$)${idPattern()}}` as const;

const NOT_FOUND = { detail: "Not found." } as const;

const unresolvable: ResolveChannel = async () => {
	throw new UrlParseError("channel handle lookup is not available");
};

export function channelsRouter({
	database,
	mediaDir,
	resolveChannel = unresolvable,
	authenticate,
}: ChannelsDeps & { authenticate: Authenticate }) {
	const { db } = database;
	const auth = requireAuth(authenticate);
	const ID = idParam();
	const DETAIL_ID = detailIdParam();

	return (
		new Hono<AuthEnv>()
			.get("/api/channel/", auth, async (c) => {
				const query = QueryDict.fromUrl(c.req.url);
				const parsed = parseListQuery(query);
				if (!parsed.ok) return c.json(parsed.errors, 400);
				const userId = c.get("userId");
				let window: ReturnType<typeof pageWindow>;
				try {
					window = pageWindow(query, await pageSizeOf(db, userId));
				} catch (error) {
					if (error instanceof PageWindowError) return c.json(error.body, 400);
					throw error;
				}
				const { rows, count } = await listChannels(db, channelFilter(userId, query, parsed.value), window);
				return c.json({
					data: await channelWires(db, userId, rows),
					paginate: window.finish(count),
				} satisfies ChannelList);
			})
			.get("/api/channel/search/", auth, async (c) => {
				const parsed = parseSearchQuery(QueryDict.fromUrl(c.req.url));
				if (!parsed.ok) return c.json(parsed.errors, 400);
				const { q } = parsed.value;
				const notFound = () => c.json({ error: `channel not found: ${q}` } satisfies ErrorBody, 404);
				let first: Awaited<ReturnType<typeof parseLinks>>[number] | undefined;
				try {
					// A search for a channel takes an ID that could name either as the channel.
					[first] = await parseLinks(q, resolveChannel, async () => "channel");
				} catch (error) {
					if (error instanceof UrlParseError) return notFound();
					throw error;
				}
				if (!first) return notFound();
				if (first.type !== "channel") return c.json({ error: "expected channel data" } satisfies ErrorBody, 400);
				const row = await findChannel(db, first.url);
				if (!row) return notFound();
				const [wire] = await channelWires(db, c.get("userId"), [row]);
				return c.json(wire);
			})
			.all("/api/channel/search/", auth, methodNotAllowed("GET, HEAD, OPTIONS"))
			// Every indexed channel, name and thumbnail only: users need to see channels to follow them.
			.get("/api/channel/discover/", auth, async (c) => {
				const userId = c.get("userId");
				const query = QueryDict.fromUrl(c.req.url);
				const kind = parseChannelKinds(query);
				if (!kind.ok) return c.json({ kind: [`"${kind.invalid}" is not a valid choice.`] }, 400);
				const window = pageWindow(query, await pageSizeOf(db, userId));
				const { rows, count } = await listChannels(db, { userId, followed: false, kind: kind.names }, window);
				const wires = await channelWires(db, userId, rows);
				return c.json({
					data: wires.map(({ kind, channel_id, channel_name, channel_thumb_url, channel_followed }) => ({
						kind,
						channel_id,
						channel_name,
						channel_thumb_url,
						channel_followed,
					})),
					paginate: window.finish(count),
				} satisfies DiscoverList);
			})
			.all("/api/channel/discover/", auth, methodNotAllowed("GET, HEAD, OPTIONS"))
			.on(["GET", "POST"], "/api/channel/follow-all/", auth, async (c) => {
				const query = QueryDict.fromUrl(c.req.url);
				const parsed = parseListQuery(query);
				if (!parsed.ok) return c.json(parsed.errors, 400);
				const action = c.req.method === "POST" ? followAll : countUnfollowed;
				return c.json({
					count: await action(db, channelFilter(c.get("userId"), query, parsed.value)),
				} satisfies FollowAllSummary);
			})
			.all("/api/channel/follow-all/", auth, methodNotAllowed("GET, POST, HEAD, OPTIONS"))
			// Follows only edit the caller's library; they never subscribe or download.
			.post(`/api/channel/${ID}/follow/`, auth, async (c) => {
				const channelId = c.req.param("channel_id");
				if (!(await follow(db, c.get("userId"), channelId))) return c.json(NOT_FOUND, 404);
				return c.json({ channel_id: channelId, channel_followed: true } satisfies FollowState);
			})
			.delete(`/api/channel/${ID}/follow/`, auth, async (c) => {
				const channelId = c.req.param("channel_id");
				await unfollow(db, c.get("userId"), channelId);
				return c.json({ channel_id: channelId, channel_followed: false } satisfies FollowState);
			})
			.all(`/api/channel/${ID}/follow/`, auth, methodNotAllowed("POST, DELETE, OPTIONS"))
			.get(`/api/channel/${DETAIL_ID}/`, auth, async (c) => {
				const row = await findChannel(db, c.req.param("channel_id"));
				if (!row) return c.json({ error: "channel not found" } satisfies ErrorBody, 404);
				const [wire] = await channelWires(db, c.get("userId"), [row]);
				return c.json(wire);
			})
			.delete(`/api/channel/${DETAIL_ID}/`, auth, requireAdmin, async (c) => {
				try {
					if (!(await deleteChannel(database, mediaDir, c.req.param("channel_id")))) {
						return c.json({ error: "channel not found" } satisfies ErrorBody, 404);
					}
					return c.body(null, 204);
				} catch (error) {
					if (error instanceof StorageKeyError) return c.json({ error: error.message }, 409);
					throw error;
				}
			})
			.get(`/api/channel/${ID}/aggs/`, auth, async (c) => {
				const aggs = await channelAggs(db, c.req.param("channel_id"));
				return aggs ? c.json(aggs) : c.json(NOT_FOUND, 404);
			})
			.all(`/api/channel/${ID}/aggs/`, auth, methodNotAllowed("GET, HEAD, OPTIONS"))
			.get(`/api/channel/${ID}/nav/`, auth, async (c) => {
				const nav = await channelNav(database, c.req.param("channel_id"), c.get("isAdmin"));
				return nav ? c.json(nav) : c.json(NOT_FOUND, 404);
			})
			.all(`/api/channel/${ID}/nav/`, auth, methodNotAllowed("GET, HEAD, OPTIONS"))
	);
}

function channelFilter(userId: number, query: QueryDict, value: ListQuery) {
	return {
		...value,
		userId,
		q: query.get("q")?.trim(),
		subscribed: value.filter === undefined ? undefined : value.filter === "subscribed",
	};
}
