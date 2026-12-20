import {
	CatalogError,
	type ChannelListing,
	catalogOf,
	channelListings,
	channelUrl,
	storedIdFrom,
} from "../../shared/sources/index.ts";
import { playlistId, seriesEntries } from "../../shared/sources/youtube/library.ts";
import { diagnosticReason, type YtDlp } from "../../shared/ytdlp/index.ts";

// django:channel/src/remote_query.py: flat listings of a channel's video, shorts and live tabs, as its source has them.

export type ChannelTab = ChannelListing;

export type SubscriptionSizes = { channel_size: number; live_channel_size: number; shorts_channel_size: number };

const SIZE_KEYS: Record<ChannelTab, { config: keyof SubscriptionSizes; overwrite: string }> = {
	videos: { config: "channel_size", overwrite: "subscriptions_channel_size" },
	shorts: { config: "shorts_channel_size", overwrite: "subscriptions_shorts_channel_size" },
	streams: { config: "live_channel_size", overwrite: "subscriptions_live_channel_size" },
};

/**
 * VideoQueryBuilder.build_query_type: null limit lists everything; true takes the channel overwrite or the
 * subscription setting, where 0 skips the tab; a number is the limit itself. Null when the tab is skipped.
 */
export function tabQuery(
	tab: ChannelTab,
	limit: null | boolean | number,
	sizes: SubscriptionSizes,
	overwrites: Record<string, unknown> = {},
): { tab: ChannelTab; limit: number | null } | null {
	if (limit === null || limit === false) return { tab, limit: null };
	if (limit === true) {
		const overwrite = overwrites[SIZE_KEYS[tab].overwrite];
		if (overwrite === 0) return null;
		if (typeof overwrite === "number" && overwrite) return { tab, limit: overwrite };
		const configured = sizes[SIZE_KEYS[tab].config];
		if (configured === 0) return null;
		return { tab, limit: configured || null };
	}
	return { tab, limit };
}

export type ChannelEntry = Record<string, unknown> & { id: string; vid_type: ChannelTab };

/** A strict listing failed; only a fixed category (diagnostic_reason, "unavailable" or "incomplete") is carried. */
export class ChannelListingError extends Error {
	readonly reason: string;

	constructor(reason: string) {
		super(reason);
		this.name = "ChannelListingError";
		this.reason = reason;
	}
}

/**
 * get_last_channel_videos: a tab whose listing fails contributes nothing, or with strict (the channel checks of
 * channel scheduling) throws ChannelListingError. queryFilter null or "unknown" lists every known tab. variants
 * narrows a catalog's listing to those variants before the limit; yt-dlp's listings have none.
 */
export async function lastChannelVideos(
	ytdlp: Pick<YtDlp, "listEntries">,
	channelId: string,
	{
		limit = null,
		queryFilter = null,
		sizes,
		strict = false,
		variants = null,
	}: {
		limit?: null | boolean | number;
		queryFilter?: string | readonly string[] | null;
		sizes: SubscriptionSizes;
		strict?: boolean;
		variants?: readonly string[] | null;
	},
): Promise<ChannelEntry[]> {
	const known: readonly string[] = channelListings(channelId);
	const tabs: readonly string[] =
		queryFilter === null || queryFilter === "unknown"
			? known
			: typeof queryFilter === "string"
				? [queryFilter]
				: queryFilter;
	const entries: ChannelEntry[] = [];
	const catalog = catalogOf(channelId);
	for (const name of tabs) {
		if (!known.includes(name)) continue;
		const query = tabQuery(name as ChannelTab, limit, sizes);
		if (!query) continue;
		if (catalog) {
			let listing: Awaited<ReturnType<typeof catalog.listing>>;
			try {
				listing = await catalog.listing(channelId, { limit: limit === null ? null : query.limit, variants });
			} catch (error) {
				if (!(error instanceof CatalogError)) throw error;
				if (!strict) continue;
				throw new ChannelListingError(error.reason);
			}
			for (const video of listing.videos) entries.push({ ...video.info, id: video.id, vid_type: query.tab });
			continue;
		}
		const listing = await ytdlp.listEntries(channelUrl(channelId, query.tab), {
			...(limit !== null && !playlistId(channelId) ? { playlistItems: `:${query.limit ?? ""}:1` } : {}),
		});
		if (!listing.ok) {
			if (!strict) continue;
			const { reason, message } = listing.failure;
			throw new ChannelListingError(reason === "incomplete" ? reason : diagnosticReason(message));
		}
		const list = playlistId(channelId);
		if (list) {
			if (listing.value.id !== list) {
				if (strict) throw new ChannelListingError("incomplete");
				continue;
			}
			entries.push(...seriesEntries(channelId, listing.value.entries));
			continue;
		}
		for (const entry of listing.value.entries) {
			entries.push({ ...entry, id: storedIdFrom(channelId, entry.id), vid_type: query.tab });
		}
	}
	return entries;
}

/** YoutubeChannel.get_channel_tabs: the known tabs, in VideoTypeEnum's order, that list at least one video. */
export async function channelTabs(
	ytdlp: Pick<YtDlp, "listEntries">,
	channelId: string,
	sizes: SubscriptionSizes,
): Promise<ChannelTab[]> {
	const tabs: ChannelTab[] = [];
	for (const tab of channelListings(channelId)) {
		if ((await lastChannelVideos(ytdlp, channelId, { limit: 1, queryFilter: tab, sizes })).length) tabs.push(tab);
	}
	return tabs;
}
