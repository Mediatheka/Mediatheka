import type { Json } from "../lib/drf-fields.ts";
import type { ParsedUrl, ResolveChannel, ResolveKind, Split } from "../lib/url-parser.ts";

// What the server needs to know about a site it archives from. Stored channel and video IDs carry their source:
// a YouTube ID is stored as it is, the ID of any other source as "<name>.<native id>" (shared/sources/index.ts).
// The stored IDs also name a channel's media folder and a video's files, <channel_id>/<video_id>.mp4: /media/ URLs,
// media_url and the filesystem rescan read the names back as IDs, so a source decides them through its ID shapes.

/** A channel as a catalog describes it, in the domain shape saveChannel stores (channel_data). */
export type CatalogChannel = Record<string, Json> & { channel_id: string; channel_name: string };

/** One video as a catalog describes it, all IDs stored ones. */
export type CatalogVideo = Readonly<{
	id: string;
	/** What the download queue reads of a video, named as in yt-dlp's info dicts (id, title, channel_id, channel, …). */
	info: Record<string, Json>;
	/** The source's details of the video, stored with its queue row. */
	metadata: Record<string, string | number | boolean | null>;
	/** The channel the video is filed under, which need not be the channel it was listed by. */
	channel: CatalogChannel;
}>;

/** What a channel link lists: its own channel, or null when it never becomes one, and its videos, newest first. */
export type CatalogListing = Readonly<{ channel: CatalogChannel | null; videos: readonly CatalogVideo[] }>;

/** A catalog lookup failed; the message is readable and safe to show, the reason a fixed diagnostic category. */
export class CatalogError extends Error {
	override name = "CatalogError";
	readonly reason: "unavailable" | "http" | "network" | "incomplete";

	constructor(message: string, reason: CatalogError["reason"]) {
		super(message);
		this.reason = reason;
	}
}

/**
 * A source's own service as the authority for its IDs and metadata, where yt-dlp names them differently. A source
 * with a catalog is listed and extracted through it instead of yt-dlp; every method throws CatalogError.
 */
export type Catalog = Readonly<{
	/** The channel's metadata, or null when the service has nothing to describe it by (it keeps what is stored). */
	channel(channelId: string): Promise<CatalogChannel | null>;
	/**
	 * Every video a channel link lists, following the service's pages to the end; limit keeps the newest that many,
	 * season only the videos of that season. Fails rather than answer with part of the listing.
	 */
	listing(channelId: string, options?: { limit?: number | null; season?: number | null }): Promise<CatalogListing>;
	/** One video in full; listed is the same video as a listing gave it, whose details the listing knows better. */
	video(videoId: string, listed?: CatalogVideo): Promise<CatalogVideo>;
	/** Whether the service knows a stored ID as a channel or a video, for IDs whose shape does not say. */
	kindOf(id: string): Promise<"channel" | "video">;
}>;

/** The channel listings a subscription scan reads, which are also the video types they yield. */
export type ChannelListing = "videos" | "streams" | "shorts";

export type Source = Readonly<{
	/** Stored in the source columns and, for every source but YouTube, the prefix of its IDs. */
	name: string;
	/** The listings every channel of this source has, in the order a scan reads them. */
	listings: readonly ChannelListing[];
	/** Whether a link with this host belongs to the source. */
	recognises(link: Split): boolean;
	/**
	 * One word of an add-to-queue or subscribe input: a link the source recognises or one of its stored IDs. The ID it
	 * answers must be one of this source's (parseLinks checks).
	 */
	parseLink(word: string, link: Split, resolveChannel: ResolveChannel, resolveKind?: ResolveKind): Promise<ParsedUrl>;
	/** Whether the downloader can fetch this source's videos; queue rows of a source without it wait in the queue. */
	downloads: boolean;
	/** The HTTPS origins the source's artwork comes from; artwork elsewhere is not fetched. Without it, any. */
	artworkOrigins?: readonly string[];
	/** Whether a stored ID has the shape of this source's channel or video IDs. */
	isChannelId(id: string): boolean;
	isVideoId(id: string): boolean;
	/** The page yt-dlp reads for a channel, or for one of its listings. */
	channelUrl(channelId: string, listing?: ChannelListing): string;
	videoUrl(videoId: string): string;
	/** The video ID a page link names, or null when the link is not one of this source's video pages. */
	videoIdOfUrl(url: string): string | null;
	/** Optional abilities; a source without one has nothing of that kind. */
	playlistUrl?(playlistId: string): string;
	channelPlaylistsUrl?(channelId: string): string;
	podcastsUrl?(channelId: string): string;
	/** Whether a video is a short, for a video whose listing did not say. */
	isShort?(videoId: string): Promise<boolean>;
	/** Lists and extracts the source's channels and videos instead of yt-dlp. */
	catalog?: Catalog;
	/** Why a channel cannot be subscribed, as a readable sentence; null when it can. */
	subscriptionRefusal?(channelId: string): string | null;
}>;
