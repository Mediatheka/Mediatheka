import { sql } from "drizzle-orm";
import { z } from "zod";
import type { Database, Executor } from "../../shared/db/client.ts";
import { channelKinds } from "../../shared/kinds.ts";
import { unstorableText } from "../../shared/lib/storable-text.ts";
import {
	type Catalog,
	CatalogError,
	catalogOf,
	channelListings,
	channelUrl,
	sourceName,
} from "../../shared/sources/index.ts";
import type { YtDlp, YtDlpFailure } from "../../shared/ytdlp/index.ts";
import { lastChannelVideos, type SubscriptionSizes } from "./remote.ts";

// django:channel/src/index.py YoutubeChannel.build_json and common/src/domain.py channel_data/save_channel:
// a channel comes from PostgreSQL, else from yt-dlp, else from the video that names it.

/** The domain dict of a channel (channel_data), as Django's video documents embed it. */
export type ChannelData = Record<string, unknown> & { channel_id: string; channel_name: string };

export type ChannelArt = (
	channelId: string,
	urls: { thumb?: string | null; banner?: string | null; tvart?: string | null },
) => Promise<void>;

export type ChannelIndexDeps = Readonly<{
	database: Database;
	ytdlp: Pick<YtDlp, "extractInfo" | "listEntries">;
	sizes: () => Promise<SubscriptionSizes>;
	channelArt: ChannelArt;
	now?: () => number;
	/** The catalog of a channel's source (shared/sources catalogOf unless given); null where yt-dlp reads it. */
	catalog?: (channelId: string) => Catalog | null;
}>;

const CHANNEL_FIELDS = new Set([
	"kind",
	"channel_kind",
	"channel_id",
	"channel_name",
	"channel_description",
	"channel_active",
	"channel_subscribed",
	"channel_last_refresh",
	"channel_overwrites",
]);
const RETIRED = new Set(["channel_subs"]);

const rowSchema = z.object({
	kind: z.enum(channelKinds),
	id: z.string(),
	name: z.string(),
	description: z.string().nullable(),
	active: z.boolean(),
	subscribed: z.boolean(),
	last_refresh: z.coerce.number(),
	overrides: z.record(z.string(), z.unknown()),
	metadata: z.record(z.string(), z.unknown()),
});

function indexMetadata(metadata: Record<string, unknown>): Record<string, unknown> {
	return "_index" in metadata ? { ...metadata, _index: "channel" } : metadata;
}

function without(data: Record<string, unknown>, drop: Set<string>): Record<string, unknown> {
	return Object.fromEntries(Object.entries(data).filter(([key]) => !drop.has(key)));
}

/** get_from_db: channel_data of the stored row, or null. */
export async function storedChannel(executor: Executor, channelId: string): Promise<ChannelData | null> {
	const rows = await executor.rows(sql`
		SELECT id, kind, name, description, active, subscribed, last_refresh, overrides, metadata FROM channel WHERE id = ${channelId}
	`);
	if (rows.length === 0) return null;
	const row = rowSchema.parse(rows[0]);
	return {
		...indexMetadata(without(row.metadata, new Set([...RETIRED, "podcasts"]))),
		kind: row.kind,
		channel_id: row.id,
		channel_name: row.name,
		channel_description: row.description,
		channel_active: row.active,
		channel_subscribed: row.subscribed,
		channel_last_refresh: row.last_refresh,
		channel_overwrites: row.overrides,
	};
}

/** save_channel: creates or overwrites the row; a podcast lookup committed meanwhile is kept. */
export async function saveChannel(database: Database, data: ChannelData): Promise<void> {
	const metadata = indexMetadata(without(data, new Set([...CHANNEL_FIELDS, ...RETIRED, "podcasts"])));
	const name = typeof data.channel_name === "string" ? data.channel_name : "";
	const description = data.channel_description === undefined ? "" : (data.channel_description as string | null);
	const active = data.channel_active === undefined ? true : Boolean(data.channel_active);
	const subscribed = Boolean(data.channel_subscribed ?? false);
	const lastRefresh = typeof data.channel_last_refresh === "number" ? data.channel_last_refresh : 0;
	const overrides =
		data.channel_overwrites && typeof data.channel_overwrites === "object" ? data.channel_overwrites : {};
	await database.transaction(async (tx) => {
		await tx.rows(sql`
			INSERT INTO channel (id, source, kind, name, description, active, subscribed, last_refresh, overrides, metadata,
				subscription_schedule, check_generation, check_policy)
			VALUES (${data.channel_id}, ${sourceName(data.channel_id)}, ${data.kind ?? "channel"}, ${name}, ${description}, ${active}, ${subscribed},
				${lastRefresh}, ${JSON.stringify(overrides)}::jsonb, ${JSON.stringify(metadata)}::jsonb, '{}'::jsonb, 0, 'inherit')
			ON CONFLICT (id) DO UPDATE SET name = EXCLUDED.name, description = EXCLUDED.description,
				active = EXCLUDED.active, subscribed = EXCLUDED.subscribed, last_refresh = EXCLUDED.last_refresh,
				overrides = EXCLUDED.overrides,
				metadata = CASE WHEN channel.metadata ? 'podcasts'
					THEN EXCLUDED.metadata || jsonb_build_object('podcasts', channel.metadata -> 'podcasts')
					ELSE EXCLUDED.metadata END
		`);
	});
}

type Thumb = { url?: unknown; width?: unknown; height?: unknown; id?: unknown };

function artUrls(thumbnails: Thumb[]) {
	const sized = thumbnails.filter((item) => typeof item.width === "number" && item.width);
	const urls: { channel_thumb_url?: string; channel_tvart_url?: string; channel_banner_url?: string } = {};
	const square = sized.find((item) => item.width === item.height);
	if (square) urls.channel_thumb_url = String(square.url);
	const uncropped = thumbnails.find((item) => item.id === "banner_uncropped");
	const tv =
		uncropped ??
		sized.find((item) => Math.floor(Number(item.width) / Number(item.height)) < 2 && item.width !== item.height);
	if (tv) urls.channel_tvart_url = String(tv.url);
	const banner = sized.find((item) => Math.floor(Number(item.width) / Number(item.height)) > 5);
	if (banner) urls.channel_banner_url = String(banner.url);
	return urls;
}

/** get_channel_tabs: the known tabs that list at least one video. */
async function channelTabs(deps: Pick<ChannelIndexDeps, "ytdlp" | "sizes">, channelId: string): Promise<string[]> {
	const sizes = await deps.sizes();
	const tabs: string[] = [];
	for (const tab of channelListings(channelId)) {
		const videos = await lastChannelVideos(deps.ytdlp, channelId, { limit: 1, queryFilter: tab, sizes });
		if (videos.length > 0) tabs.push(tab);
	}
	return tabs;
}

/**
 * get_from_youtube and process_youtube_meta: the channel as YouTube shows it now, or yt-dlp's failure, whose message
 * tells a channel that is gone from one that could not be read.
 */
export async function lookupChannel(
	deps: Pick<ChannelIndexDeps, "ytdlp" | "sizes" | "now" | "catalog">,
	channelId: string,
): Promise<{ ok: true; data: ChannelData } | { ok: false; failure: YtDlpFailure }> {
	const catalog = (deps.catalog ?? catalogOf)(channelId);
	if (catalog) return lookupInCatalog(deps, catalog, channelId);
	const info = await deps.ytdlp.extractInfo(channelUrl(channelId), {
		noPlaylist: false,
		playlistItems: "0,0",
	});
	if (!info.ok) return { ok: false, failure: info.failure };
	const meta = info.value as Record<string, unknown>;
	const thumbnails = (Array.isArray(meta.thumbnails) ? [...meta.thumbnails] : []).reverse() as Thumb[];
	const now = deps.now ?? (() => Math.floor(Date.now() / 1000));
	const data: ChannelData = {
		channel_active: true,
		channel_description: (meta.description as string | undefined) || null,
		channel_id: channelId,
		channel_last_refresh: now(),
		channel_name: (meta.uploader as string | undefined) || String(meta.id),
		channel_subscribed: false,
		channel_tags: Array.isArray(meta.tags) ? meta.tags : [],
		channel_tabs: await channelTabs(deps, channelId),
		...artUrls(thumbnails),
	};
	return { ok: true, data };
}

/** A channel as its source's catalog describes it; a catalog that has nothing to say about it fails the lookup. */
async function lookupInCatalog(
	deps: Pick<ChannelIndexDeps, "now">,
	catalog: Catalog,
	channelId: string,
): Promise<{ ok: true; data: ChannelData } | { ok: false; failure: YtDlpFailure }> {
	let described: ChannelData | null;
	try {
		described = await catalog.channel(channelId);
	} catch (error) {
		if (!(error instanceof CatalogError)) throw error;
		return { ok: false, failure: { kind: "other", reason: error.reason, message: error.message } };
	}
	if (!described) {
		const message = `${channelId}: its source describes this channel only through its videos`;
		return { ok: false, failure: { kind: "other", reason: "incomplete", message } };
	}
	return { ok: true, data: catalogChannelData(deps, described) };
}

function catalogChannelData(deps: Pick<ChannelIndexDeps, "now">, described: ChannelData): ChannelData {
	const now = deps.now ?? (() => Math.floor(Date.now() / 1000));
	return { channel_active: true, channel_subscribed: false, channel_last_refresh: now(), ...described };
}

/**
 * Stores a channel a catalog named for a video or listing, with its artwork, unless it is stored already. The
 * catalog's full description wins over what came with a video; without one the given data is all there is.
 */
export async function indexDescribedChannel(deps: ChannelIndexDeps, given: ChannelData): Promise<void> {
	if (await storedChannel(deps.database, given.channel_id)) return;
	const catalog = (deps.catalog ?? catalogOf)(given.channel_id);
	const described = (await catalog?.channel(given.channel_id)) ?? given;
	// Queue rows name the given ID; a channel stored under another one would leave them without their channel.
	if (described.channel_id !== given.channel_id) {
		throw new Error(`${given.channel_id}: its source describes it as channel ${described.channel_id}`);
	}
	// Checked before its artwork is fetched, so a channel that cannot be stored leaves nothing behind.
	const unstorable = unstorableText(described);
	if (unstorable) {
		throw new CatalogError(
			`${given.channel_id}: its source sent text the archive cannot store (${unstorable})`,
			"incomplete",
		);
	}
	const data = catalogChannelData(deps, described);
	await deps.channelArt(data.channel_id, {
		thumb: data.channel_thumb_url as string | undefined,
		banner: data.channel_banner_url as string | undefined,
		tvart: data.channel_tvart_url as string | undefined,
	});
	await saveChannel(deps.database, data);
}

/** The channel, built from yt-dlp when it is not stored (process_youtube_meta), or null without metadata. */
async function fromYoutube(deps: ChannelIndexDeps, channelId: string): Promise<ChannelData | null> {
	const found = await lookupChannel(deps, channelId);
	return found.ok ? found.data : null;
}

/**
 * build_json: the stored channel, else the channel from yt-dlp with its art downloaded, else, given the
 * metadata of one of its videos, an inactive channel named after the uploader. Throws when nothing works.
 */
export async function buildChannel(
	deps: ChannelIndexDeps,
	channelId: string,
	{ fallback, downloadArt = true }: { fallback?: Record<string, unknown>; downloadArt?: boolean } = {},
): Promise<{ data: ChannelData; stored: boolean }> {
	const stored = await storedChannel(deps.database, channelId);
	if (stored) return { data: stored, stored: true };
	let built: ChannelData | null = null;
	try {
		built = await fromYoutube(deps, channelId);
	} catch (error) {
		if (!fallback) throw error;
	}
	if (!built && fallback) {
		const now = deps.now ?? (() => Math.floor(Date.now() / 1000));
		return {
			data: {
				channel_active: false,
				channel_last_refresh: now(),
				channel_name: String(fallback.uploader),
				channel_id: channelId,
				channel_subscribed: false,
				channel_tags: [],
			},
			stored: false,
		};
	}
	if (!built) throw new Error(`${channelId}: Failed to get metadata`);
	if (downloadArt) {
		await deps.channelArt(channelId, {
			thumb: built.channel_thumb_url as string | undefined,
			banner: built.channel_banner_url as string | undefined,
			tvart: built.channel_tvart_url as string | undefined,
		});
	}
	return { data: built, stored: false };
}

/** build_json(upload=True): makes sure the channel is indexed and returns its domain dict. */
export async function indexChannel(
	deps: ChannelIndexDeps,
	channelId: string,
	options: { fallback?: Record<string, unknown>; downloadArt?: boolean } = {},
): Promise<ChannelData> {
	const { data, stored } = await buildChannel(deps, channelId, options);
	if (!stored) await saveChannel(deps.database, data);
	return data;
}
