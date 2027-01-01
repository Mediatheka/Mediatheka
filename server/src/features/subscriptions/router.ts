import { sql } from "drizzle-orm";
import { type Context, Hono } from "hono";
import { createMiddleware } from "hono/factory";
import { z } from "zod";
import type { Database } from "../../shared/db/client.ts";
import { type Json, ServerError } from "../../shared/lib/drf-fields.ts";
import { isHtmlInput } from "../../shared/lib/drf-serializer.ts";
import { QueryDict, split, truthy } from "../../shared/lib/python.ts";
import { readBody } from "../../shared/lib/request-body.ts";
import { type AuthEnv, type Authenticate, requireAdmin, requireAuth } from "../../shared/middleware/auth.ts";
import { methodNotAllowed } from "../../shared/middleware/method-not-allowed.ts";
import {
	channelOverridesOf,
	idPattern,
	subscriptionRefusal,
	subscriptionRefusalOf,
	VARIANTS_OVERRIDE,
	variantsOf,
} from "../../shared/sources/index.ts";
import { parseChannelKinds } from "../channels/schema.ts";
import { knownKind } from "../channels/stored-kind.ts";
import {
	cannotIndexChannel,
	changeChannelSubscribe,
	ensureFollow,
	type IndexChannel,
	SubscriptionRefusedError,
	setOverwrites,
} from "./channel-state.ts";
import {
	describeChannelPolicy,
	describeGlobalPolicy,
	PolicyError,
	savePolicy,
	UnknownChannelError,
	validatePolicy,
} from "./check-policy.ts";
import { applyDefault, applyPreset, type Config, configured, defaultPreset, type Enqueue } from "./presets.ts";
import {
	ChannelAddressError,
	createRequest,
	decide,
	fulfilRequests,
	lockRequest,
	ownRequests,
	PENDING,
	pendingRequests,
	requestWire,
	TooManyRequestsError,
} from "./requests.ts";
import { applyRetention, previewRetention, type RetentionDeps, RetentionError } from "./retention.ts";
import {
	channelUpdateWire,
	type ErrorBody,
	parseChannelUpdate,
	parseDecision,
	parsePreset,
	parseRequestCreate,
	type RequestList,
	type RequestResult,
	type SubscribeAllSummary,
	sourceOverrideErrors,
	variantErrors,
} from "./schema.ts";
import { settingsOf } from "./subscribe.ts";
import { youtubeChannel } from "./window-policy.ts";

// The writing channel routes of django:channel/views.py: subscribing with presets (POST /api/channel/ and
// /api/channel/{id}/), subscribe-all and channel requests. features/channels serves the reads and follows.

export type SubscriptionsDeps = {
	database: Database;
	/** Starts subscribe_to, extract_download and index_playlists. */
	enqueue: Enqueue;
	/** Django's TIME_ZONE (the TZ variable): request timestamps and fixed channel check plans. */
	timeZone: string;
	/**
	 * Indexes a channel that is not indexed yet, as Django's change_subscribe and channel_overwrites do in the web
	 * process. features/channels' indexChannel provides it; without it such a request fails with 500.
	 */
	indexChannel?: IndexChannel;
	/** The clock of policy changes (timezone.now). */
	now?: () => Date;
	/** The videos-tab lookups and media folder of the Keep videos preview and save; without them those routes fail. */
	retention?: Pick<RetentionDeps, "ytdlp" | "mediaDir" | "now">;
};

// Django's URL converters; channel IDs that are not YouTube's carry their source prefix.
const channelIdParam = () =>
	`:channel_id{(?!(?:search|discover|follow-all|subscribe-all|request)/?$)${idPattern()}}` as const;
const REQUEST_ID = ":request_id{[0-9]+}";
const slugParam = () => `:channel_id{${idPattern()}}` as const;
const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

// django.views.defaults.server_error without a 500 template: the page of every uncaught exception.
const SERVER_ERROR_PAGE =
	'\n<!doctype html>\n<html lang="en">\n<head>\n  <title>Server Error (500)</title>\n</head>\n<body>\n  <h1>Server Error (500)</h1><p></p>\n</body>\n</html>\n';

const KEEP_LATEST_MESSAGE = "keep_latest must be a whole number from 1 to 2147483647, or empty to keep everything.";
const windowSizeSchema = z
	.int({ error: KEEP_LATEST_MESSAGE })
	.min(1, { error: KEEP_LATEST_MESSAGE })
	.max(2147483647, { error: KEEP_LATEST_MESSAGE });
/** ?keep_latest=N previews a window; empty or absent previews Keep everything. */
const keepLatestQuery = z
	.string()
	.regex(/^(?:[1-9][0-9]*)?$/)
	.transform((value) => (value === "" ? null : Number(value)))
	.pipe(windowSizeSchema.nullable());
const retentionType = z.enum(["videos", "shorts"]).default("videos");
/** A window needs the confirmation its preview returned; clearing one deletes nothing. */
const retentionSave = z
	.object(
		{
			keep_latest: windowSizeSchema.nullable(),
			type: retentionType,
			confirmation: z.string({ error: "confirmation must be the string the preview returned." }).max(128).optional(),
		},
		{ error: "Expected an object with keep_latest and confirmation." },
	)
	.strict()
	.refine((value) => value.keep_latest === null || value.confirmation !== undefined, {
		error: "confirmation is required with a window: send the one the preview returned.",
	})
	.transform((value) => ({
		type: value.type,
		keep_latest: value.keep_latest,
		confirmation: value.confirmation ?? null,
	}));

/** DRF's AdminWriteOnly after requireAuth: reads for every account, writes for administrators. */
const adminWriteOnly = createMiddleware<AuthEnv>(async (c, next) =>
	SAFE_METHODS.has(c.req.method) ? next() : requireAdmin(c, next),
);

/** request.data of DRF, or its parse error. */
async function requestData(c: Context): Promise<{ data: Json } | { response: Response }> {
	const body = await readBody(c.req.raw);
	if ("status" in body) return { response: c.json({ detail: body.detail }, body.status) };
	return { data: body.data as Json };
}

function isObject(value: Json): value is { [key: string]: Json } {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Python's data[key] on decoded JSON: a list, string or number has no such key and raises, so Django answers 500. */
function item(data: Json, key: string): Json | undefined {
	if (!isObject(data)) throw new ServerError(`request data has no key ${key}`);
	return Object.hasOwn(data, key) ? data[key] : undefined;
}

export function subscriptionsRouter({
	database,
	enqueue,
	timeZone,
	indexChannel = cannotIndexChannel,
	now = () => new Date(),
	retention,
	authenticate,
}: SubscriptionsDeps & { authenticate: Authenticate }) {
	const CHANNEL_ID = channelIdParam();
	const SLUG = slugParam();
	const auth = requireAuth(authenticate);
	const subscribeDeps = { database, indexChannel, timeZone };

	async function presetContext() {
		return { executor: database, enqueue, config: await settingsOf(database) };
	}

	/** ChannelSubscribeAllApiView._summary: unsubscribed channels not marked gone, and how many keep a window. */
	async function subscribeAllSummary(rows: { with_window: boolean }[]): Promise<SubscribeAllSummary> {
		const { preset } = defaultPreset(await settingsOf(database));
		return {
			count: rows.length,
			with_window: rows.filter((row) => row.with_window).length,
			default_preset: preset,
		};
	}

	/** Unsubscribed channels not marked gone that their source lets be subscribed, by name. */
	async function subscribableChannels(kinds?: string[]): Promise<{ id: string; with_window: boolean }[]> {
		const rows = await database.rows(sql`
			SELECT id, (overrides ->> 'rolling_window_size' IS NOT NULL
				OR overrides ->> 'rolling_window_shorts_size' IS NOT NULL) AS with_window
			FROM channel WHERE NOT subscribed AND active
			${kinds === undefined ? sql`` : sql`AND kind IN ${kinds}`}
			ORDER BY name, id
		`);
		return rows
			.map((row) => ({ id: String(row.id), with_window: row.with_window === true }))
			.filter((row) => subscriptionRefusal(row.id) === null);
	}

	/** ChannelCheckScheduleView.post: validates first, so an invalid policy for an unknown channel answers 400. */
	async function changePolicy(c: Context, channelId?: string): Promise<Response> {
		const body = await requestData(c);
		if ("response" in body) return body.response;
		// request.data.get("schedule"): a JSON list, string or number has no get and counts as no schedule.
		const value = isObject(body.data) ? body.data.schedule : undefined;
		let policy: string;
		try {
			policy = validatePolicy(value, { channel: channelId !== undefined });
		} catch (error) {
			if (error instanceof PolicyError) return c.json({ error: error.message } satisfies ErrorBody, 400);
			throw error;
		}
		try {
			await savePolicy(database, { policy, channelId, timeZone, now: now() });
		} catch (error) {
			if (error instanceof UnknownChannelError) return c.json({ detail: "Not found." }, 404);
			throw error;
		}
		return describePolicy(c, channelId);
	}

	function retentionDeps(): RetentionDeps {
		if (!retention) throw new ServerError("channel retention is not available in this process");
		return { database, enqueue, ...retention };
	}

	/** The Keep videos routes answer a refusal with its status and message. */
	async function retentionAnswer(c: Context, work: () => Promise<unknown>): Promise<Response> {
		try {
			const result = await work();
			return result === null ? c.json({ detail: "Not found." }, 404) : c.json(result as object);
		} catch (error) {
			if (error instanceof RetentionError) return c.json({ error: error.message } satisfies ErrorBody, error.status);
			throw error;
		}
	}

	/** ChannelCheckScheduleView.get */
	async function describePolicy(c: Context, channelId?: string): Promise<Response> {
		if (channelId === undefined) return c.json(await describeGlobalPolicy(database, timeZone));
		const described = await describeChannelPolicy(database, channelId, timeZone);
		return described ? c.json(described) : c.json({ detail: "Not found." }, 404);
	}

	return (
		new Hono<AuthEnv>()
			.onError((error, c) => {
				console.error(error);
				return c.html(SERVER_ERROR_PAGE, 500);
			})
			// Subscribe and unsubscribe a list of channels (ChannelApiListView.post); GET is features/channels'.
			.post("/api/channel/", auth, requireAdmin, async (c) => {
				const body = await requestData(c);
				if ("response" in body) return body.response;
				const data = body.data;
				const toAdd = item(data, "data");
				if (toAdd === undefined) {
					console.log("missing expected data key");
					return c.json({ message: "missing expected data key" }, 400);
				}
				const input = data as { [key: string]: Json };
				const preset = parsePreset(
					Object.fromEntries(
						["preset", "keep_latest"].filter((key) => key in input).map((key) => [key, input[key] ?? null]),
					),
				);
				if (!preset.ok) return c.json(preset.errors, 400);
				// Python iterates whatever data holds: a string by characters, an object by keys; indexing those fails.
				const items: Json[] = Array.isArray(toAdd)
					? toAdd
					: typeof toAdd === "string"
						? [...toAdd]
						: isObject(toAdd)
							? Object.keys(toAdd)
							: (() => {
									throw new ServerError("data is not iterable");
								})();
				const words: string[] = [];
				for (const channelItem of items) {
					if (!isObject(channelItem)) continue;
					const channelId = item(channelItem, "channel_id");
					if (channelId === undefined || !truthy(item(channelItem, "channel_subscribed"))) continue;
					words.push(...split(String(channelId)));
				}
				const refusal = await subscriptionRefusalOf(words, knownKind(database));
				if (refusal) return c.json({ error: refusal } satisfies ErrorBody, 400);
				const pending: string[] = [];
				for (const channelItem of items) {
					const channelId = item(channelItem, "channel_id");
					const subscribed = item(channelItem, "channel_subscribed");
					if (channelId === undefined || subscribed === undefined) throw new ServerError("missing channel key");
					if (truthy(subscribed)) pending.push(String(channelId));
					else {
						console.log(`[${String(channelId)}] unsubscribe from channel`);
						await changeChannelSubscribe(subscribeDeps, String(channelId), false);
					}
				}
				if (pending.length) {
					await enqueue("subscribe_to", {
						url_str: pending.join(" "),
						expected_type: "channel",
						preset: preset.value.preset ?? null,
						keep_latest: preset.value.keep_latest ?? null,
						account_id: c.get("userId"),
					});
				}
				return c.json(data);
			})
			// Subscription, preset and overrides of one channel (ChannelApiView.post); GET and DELETE are features/channels'.
			.post(`/api/channel/${CHANNEL_ID}/`, auth, requireAdmin, async (c) => {
				const channelId = c.req.param("channel_id");
				const [found] = await database.rows(sql`SELECT subscribed, overrides FROM channel WHERE id = ${channelId}`);
				if (!found) return c.json({ error: "channel not found" } satisfies ErrorBody, 404);
				const body = await requestData(c);
				if ("response" in body) return body.response;
				const parsed = await parseChannelUpdate(body.data, isHtmlInput(c.req.header("Content-Type")));
				if (!parsed.ok) return c.json(parsed.errors, 400);
				const update = parsed.value;
				const { rolling_window_shorts_size: shorts, ...otherSettings } = update.channel_overwrites ?? {};
				const hasShorts = youtubeChannel(channelId);
				if (shorts != null && !hasShorts)
					return c.json({ channel_overwrites: { rolling_window_shorts_size: ["This source has no Shorts."] } }, 400);
				const variants = variantErrors(variantsOf(channelId), update.channel_overwrites?.[VARIANTS_OVERRIDE]);
				if (variants) return c.json(variants, 400);
				const own = sourceOverrideErrors(channelOverridesOf(channelId), update.channel_overwrites);
				if (own) return c.json(own, 400);
				const wasSubscribed = found.subscribed === true;
				const overrides = found.overrides;
				if (update.channel_subscribed !== undefined) {
					try {
						await changeChannelSubscribe(subscribeDeps, channelId, update.channel_subscribed);
					} catch (error) {
						if (error instanceof SubscriptionRefusedError)
							return c.json({ error: error.message } satisfies ErrorBody, 400);
						throw error;
					}
				}
				// The subscribing admin follows it; unfollowing stays possible.
				if (update.channel_subscribed && !wasSubscribed) await ensureFollow(database, c.get("userId"), channelId);
				// An explicit preset (Configuration tab or subscribe menu); otherwise a fresh subscription gets the default.
				if (update.preset || (update.channel_subscribed && !(wasSubscribed || configured(overrides)))) {
					// Variants saved in the same request are the ones the preset queues.
					const chosen = update.channel_overwrites?.[VARIANTS_OVERRIDE];
					const context = {
						...(await presetContext()),
						...(chosen === undefined ? {} : { variants: Array.isArray(chosen) ? (chosen as string[]) : null }),
					};
					if (update.preset) await applyPreset(context, channelId, update.preset, update.keep_latest ?? null);
					else await applyDefault(context, channelId);
				}
				const overwrites = hasShorts ? update.channel_overwrites : otherSettings;
				if (overwrites && Object.keys(overwrites).length) {
					await setOverwrites(subscribeDeps, channelId, overwrites);
					if (overwrites.index_playlists) await enqueue("index_playlists", { channel_id: channelId });
				}
				return c.json(channelUpdateWire(update));
			})
			.get("/api/channel/subscribe-all/", auth, requireAdmin, async (c) => {
				const kind = parseChannelKinds(QueryDict.fromUrl(c.req.url));
				if (!kind.ok) return c.json({ kind: [`"${kind.invalid}" is not a valid choice.`] }, 400);
				return c.json(await subscribeAllSummary(await subscribableChannels(kind.names)));
			})
			// Every unsubscribed channel not marked gone, with the global default preset; it takes no preset, because a
			// window for all of them would delete most of an imported library.
			.post("/api/channel/subscribe-all/", auth, requireAdmin, async (c) => {
				const kind = parseChannelKinds(QueryDict.fromUrl(c.req.url));
				if (!kind.ok) return c.json({ kind: [`"${kind.invalid}" is not a valid choice.`] }, 400);
				const rows = await subscribableChannels(kind.names);
				const summary = await subscribeAllSummary(rows);
				if (rows.length) {
					await enqueue("subscribe_to", {
						url_str: rows.map((row) => String(row.id)).join(" "),
						expected_type: "channel",
						account_id: c.get("userId"),
					});
				}
				return c.json(summary);
			})
			.all("/api/channel/subscribe-all/", auth, requireAdmin, methodNotAllowed("GET, POST, HEAD, OPTIONS"))
			// The global channel check policy and one channel's own (ChannelCheckScheduleView).
			.get("/api/task/channel-checks/", auth, requireAdmin, (c) => describePolicy(c))
			.post("/api/task/channel-checks/", auth, requireAdmin, (c) => changePolicy(c))
			.all("/api/task/channel-checks/", auth, requireAdmin, methodNotAllowed("GET, POST, HEAD, OPTIONS"))
			.get(`/api/channel/${SLUG}/schedule/`, auth, requireAdmin, (c) => describePolicy(c, c.req.param("channel_id")))
			.post(`/api/channel/${SLUG}/schedule/`, auth, requireAdmin, (c) => changePolicy(c, c.req.param("channel_id")))
			.all(`/api/channel/${SLUG}/schedule/`, auth, requireAdmin, methodNotAllowed("GET, POST, HEAD, OPTIONS"))
			// Keep videos: what saving a choice does, then the save that deletes exactly the confirmed count.
			.get(`/api/channel/${SLUG}/retention/`, auth, requireAdmin, async (c) => {
				const type = retentionType.safeParse(c.req.query("type"));
				if (!type.success || (c.req.queries("type")?.length ?? 0) > 1)
					return c.json({ error: "type must be videos or shorts." }, 400);
				const parsed = keepLatestQuery.safeParse(c.req.query("keep_latest") ?? "");
				if (!parsed.success) return c.json({ error: KEEP_LATEST_MESSAGE } satisfies ErrorBody, 400);
				return retentionAnswer(c, () =>
					previewRetention(retentionDeps(), c.req.param("channel_id"), parsed.data, type.data),
				);
			})
			.post(`/api/channel/${SLUG}/retention/`, auth, requireAdmin, async (c) => {
				const body = await requestData(c);
				if ("response" in body) return body.response;
				const parsed = retentionSave.safeParse(body.data);
				if (!parsed.success)
					return c.json({ error: parsed.error.issues[0]?.message ?? "invalid" } satisfies ErrorBody, 400);
				const { keep_latest, confirmation, type } = parsed.data;
				return retentionAnswer(c, () =>
					applyRetention(retentionDeps(), c.req.param("channel_id"), keep_latest, confirmation, type),
				);
			})
			.all(`/api/channel/${SLUG}/retention/`, auth, requireAdmin, methodNotAllowed("GET, POST, HEAD, OPTIONS"))
			.get("/api/channel/request/", auth, async (c) =>
				c.json({ data: await ownRequests(database, c.get("userId"), timeZone) } satisfies RequestList),
			)
			// Ask admins to add a channel; an indexed channel is followed at once instead.
			.post("/api/channel/request/", auth, async (c) => {
				const body = await requestData(c);
				if ("response" in body) return body.response;
				const parsed = parseRequestCreate(body.data);
				if (!parsed.ok) return c.json(parsed.errors, 400);
				let created: Awaited<ReturnType<typeof createRequest>>;
				try {
					created = await createRequest(database, c.get("userId"), parsed.value.url);
				} catch (error) {
					if (error instanceof ChannelAddressError) return c.json({ error: error.message } satisfies ErrorBody, 400);
					if (error instanceof TooManyRequestsError) {
						return c.json({ error: "too many pending channel requests" } satisfies ErrorBody, 429);
					}
					throw error;
				}
				if (created.kind === "indexed") {
					return c.json({ result: "indexed", channel_id: created.channelId, request: null } satisfies RequestResult);
				}
				const request = await requestWire(database, created.requestId, timeZone, false);
				return c.json(
					{ result: created.kind, channel_id: request.channel_id, request } satisfies RequestResult,
					created.kind === "created" ? 201 : 200,
				);
			})
			.all("/api/channel/request/", auth, methodNotAllowed("GET, POST, HEAD, OPTIONS"))
			.get("/api/channel/request/pending/", auth, requireAdmin, async (c) =>
				c.json({ data: await pendingRequests(database, timeZone) } satisfies RequestList),
			)
			.all("/api/channel/request/pending/", auth, requireAdmin, methodNotAllowed("GET, HEAD, OPTIONS"))
			.post(`/api/channel/request/${REQUEST_ID}/:decision{approve|reject}/`, auth, requireAdmin, async (c) => {
				const approved = c.req.param("decision") === "approve";
				const requestId = Number(c.req.param("request_id"));
				const body = await requestData(c);
				if ("response" in body) return body.response;
				const parsed = parseDecision(body.data);
				if (!parsed.ok) return c.json(parsed.errors, 400);
				const outcome = await database.transaction(async (tx) => {
					const found = await lockRequest(tx, requestId);
					if (!found) return "missing" as const;
					if (found.status !== PENDING) return "decided" as const;
					await decide(tx, requestId, c.get("userId"), {
						approved,
						reason: parsed.value.reason,
						preset: parsed.value.preset,
						keepLatest: parsed.value.keep_latest,
					});
					// The same subscribe_to task as the admin's Subscribe action.
					if (approved) {
						await enqueue("subscribe_to", { url_str: found.channel_id ?? found.url, expected_type: "channel" }, tx);
					}
					return found;
				});
				if (outcome === "missing") return c.json({ detail: "Not found." }, 404);
				if (outcome === "decided") return c.json({ error: "already decided" } satisfies ErrorBody, 409);
				if (approved && outcome.channel_id) {
					// Already indexed meanwhile: followers need not wait for the task.
					const [indexed] = await database.rows(sql`SELECT 1 FROM channel WHERE id = ${outcome.channel_id}`);
					if (indexed) await fulfilRequests({ database, enqueue }, outcome.channel_id);
				}
				return c.json(await requestWire(database, requestId, timeZone, true));
			})
			.all(
				`/api/channel/request/${REQUEST_ID}/:decision{approve|reject}/`,
				auth,
				requireAdmin,
				methodNotAllowed("POST, OPTIONS"),
			)
	);
}

/** Answers unsupported methods of the channel list and detail routes once both routers are mounted. */
export function channelMethodFallbacks(authenticate: Authenticate) {
	const auth = requireAuth(authenticate);
	const CHANNEL_ID = channelIdParam();
	return new Hono<AuthEnv>()
		.all("/api/channel/", auth, adminWriteOnly, methodNotAllowed("GET, POST, HEAD, OPTIONS"))
		.all(`/api/channel/${CHANNEL_ID}/`, auth, adminWriteOnly, methodNotAllowed("GET, POST, DELETE, HEAD, OPTIONS"));
}

export type { Config };
