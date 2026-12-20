import type { ChannelKind } from "../kinds.ts";
import type { Json } from "../lib/drf-fields.ts";
import type { ParsedUrl, ResolveChannel, ResolveKind, Split } from "../lib/url-parser.ts";

// What the server needs to know about a site it archives from. Stored channel and video IDs carry their source:
// a YouTube ID is stored as it is, the ID of any other source as "<name>.<native id>" (shared/sources/index.ts).
// The stored IDs also name a channel's media folder and a video's files, <channel_id>/<video_id>.mp4: /media/ URLs,
// media_url and the filesystem rescan read the names back as IDs, so a source decides them through its ID shapes.

/** A channel as a catalog describes it, in the domain shape saveChannel stores (channel_data). */
export type CatalogChannel = Record<string, Json> & { kind?: ChannelKind; channel_id: string; channel_name: string };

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

/**
 * What a channel link lists: its own channel, or null when it never becomes one, and its videos, newest first. A
 * bounded check (ListingOptions.check) also answers where its deeper pass goes on next time, null once it reached
 * the end of the listing.
 */
export type CatalogListing = Readonly<{
	channel: CatalogChannel | null;
	videos: readonly CatalogVideo[];
	cursor?: ListingCursor | null;
}>;

/** A position in a channel's listings: which of them, and which page of it. */
export type ListingCursor = Readonly<{ listing: number; page: number }>;

/**
 * A subscription's check for new videos, bounded: pages bounds listing requests and episodes bounds subsequent detail requests. It
 * reads the newest pages while they hold new videos, then goes on with older pages from cursor (null: from the top),
 * so videos behind known pages are found within a few checks; pause runs between two page requests.
 */
export type ListingCheck = Readonly<{
	cursor: ListingCursor | null;
	pages: number;
	episodes: number;
	pause: () => Promise<void>;
}>;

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
	 * season only the videos of that season, variants only the videos of those variants (metadata.variant; null for
	 * all). Fails rather than answer with part of the listing.
	 *
	 * known makes it a check for new videos: the IDs the archive knows already. The service's newest-first listing is
	 * then read only as far as needed, up to the limit, or without one up to a page holding nothing but known videos.
	 */
	listing(channelId: string, options?: ListingOptions): Promise<CatalogListing>;
	/** One video in full; listed is the same video as a listing gave it, whose details the listing knows better. */
	video(videoId: string, listed?: CatalogVideo): Promise<CatalogVideo>;
	/** Whether the service knows a stored ID as a channel or a video, for IDs whose shape does not say. */
	kindOf(id: string): Promise<"channel" | "video">;
	/**
	 * A queued video right before its download: as its page describes it now, checked against the queue row
	 * (queued), or the reason it cannot be downloaded. A source whose catalog lacks it does not download through it.
	 */
	download?(videoId: string, queued: CatalogVideo): Promise<CatalogDownload | DownloadRefusal>;
	/**
	 * Whether the service still offers a video: "gone" only when it says so itself, "offered" while it serves it,
	 * whatever end date it announced before. Throws CatalogError when its answer settles neither.
	 */
	availability?(videoId: string): Promise<"offered" | "gone">;
}>;

export type ListingOptions = Readonly<{
	limit?: number | null;
	season?: number | null;
	variants?: readonly string[] | null;
	/** With check: the videos already archived, queued or ignored, whose pages a check does not need. */
	known?: ReadonlySet<string> | null;
	check?: ListingCheck | null;
}>;

/**
 * Why a video cannot be downloaded, in the words of its source: a readable message and a fixed reason. It is no
 * outage of the source, so it never stops a download run nor makes it retry; expired and geo-blocked videos are
 * not retried automatically at all, an age-restricted one with the daily retries of any failed download.
 */
export type DownloadRefusal = Readonly<{
	refused: "expired" | "geo_blocked" | "age_restricted";
	message: string;
}>;

/** Every reason a source refuses a download for. */
export const REFUSALS: readonly DownloadRefusal["refused"][] = ["expired", "geo_blocked", "age_restricted"];

/** The final download refusals: they do not change by waiting, so no automatic retry asks again. */
export const FINAL_REFUSALS: readonly DownloadRefusal["refused"][] = ["expired", "geo_blocked"];

/** A catalog's video ready to be downloaded through yt-dlp, whose answers the catalog reads in its own terms. */
export type CatalogDownload = Readonly<{
	/**
	 * The video as its page describes it now; it names the file and is the archive's metadata of it. archiveInfo may
	 * settle what only the download decides, such as the variant of a video whose renditions are formats of it.
	 */
	video: CatalogVideo;
	/**
	 * yt-dlp's format selection for it, from the configured format and sort (null where none is set) and the
	 * channel's overrides, of which a source reads only its own (Source.channelOverrides).
	 */
	format(
		format: string | null,
		sort: readonly string[] | null,
		overrides?: Readonly<Record<string, unknown>>,
	): { format: string; sort: string[] };
	/**
	 * yt-dlp's info of the download in the archive's terms: the file's formats, chapters and subtitles from yt-dlp,
	 * the identity and metadata from the catalog. Throws when yt-dlp downloaded another video than this one.
	 */
	archiveInfo(info: Readonly<Record<string, unknown>>): Record<string, unknown>;
	/** The refusal a failed yt-dlp download of it means, or null for an ordinary failure. */
	refusalOf(failure: DownloadFailure): DownloadRefusal | null;
}>;

/**
 * How one stream request of a download ended: a format's download or check ("stream", its format ID) or the fetch of
 * an HLS manifest ("manifest", no format yet), whether it succeeded and its HTTP status (null for none or unknown).
 */
export type StreamRequest = Readonly<{
	kind: "stream" | "manifest";
	formatId: string | null;
	ok: boolean;
	status: number | null;
}>;

/**
 * A failed yt-dlp download: its final message and how every stream request on the way ended, the format checks and
 * manifests included. The streams tell refused streams from a refused page, which the message alone cannot: after
 * failed format checks it only says that no format is available, after refused manifests that none was found.
 */
export type DownloadFailure = Readonly<{ message: string; streams: readonly StreamRequest[] }>;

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
	/**
	 * Whether yt-dlp's requests for this source carry the YouTube session: the stored cookies (and their write-back),
	 * the PO token provider and the bot check. Without it they carry none of it.
	 */
	ytdlpSession?: boolean;
	/** Whether SponsorBlock knows this source's videos; an ID of a source without it is never sent there. */
	sponsorBlock?: boolean;
	/** What yt-dlp downloads a video from; its page (videoUrl) without it. */
	downloadTarget?(videoId: string): string;
	/** The HTTPS origins the source's artwork comes from; artwork elsewhere is not fetched. Without it, any. */
	artworkOrigins?: readonly string[];
	/** Whether a stored ID has the shape of this source's channel or video IDs. */
	isChannelId(id: string): boolean;
	isVideoId(id: string): boolean;
	/** The page yt-dlp reads for a channel, or for one of its listings. */
	channelUrl(channelId: string, listing?: ChannelListing): string;
	/** The page a person opens for a channel, null for a channel without one; channelUrl without it. */
	channelPageUrl?(channelId: string): string | null;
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
	/**
	 * The variants this source's videos come in (their metadata.variant), the first the one a subscription takes
	 * unless the channel's subscriptions_variants override names others. Without it a source has no variants.
	 */
	variants?: readonly string[];
	/**
	 * The variant an archived video of another variant counts as, for a source whose renditions are formats of one
	 * episode: it is that episode, listed and kept under the variant a subscription takes.
	 */
	renditionOf?: Readonly<Record<string, string>>;
	/** Channel overrides only this source's channels take, absent from the answers for every other channel. */
	channelOverrides?: readonly string[];
}>;
