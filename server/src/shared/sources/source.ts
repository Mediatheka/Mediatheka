import type { ParsedUrl, ResolveChannel, Split } from "../lib/url-parser.ts";

// What the server needs to know about a site it archives from. Stored channel and video IDs carry their source:
// a YouTube ID is stored as it is, the ID of any other source as "<name>.<native id>" (shared/sources/index.ts).
// The stored IDs also name a channel's media folder and a video's files, <channel_id>/<video_id>.mp4: /media/ URLs,
// media_url and the filesystem rescan read the names back as IDs, so a source decides them through its ID shapes.

/** The channel listings a subscription scan reads, which are also the video types they yield. */
export type ChannelListing = "videos" | "streams" | "shorts";

export type Source = Readonly<{
	/** Stored in the source columns and, for every source but YouTube, the prefix of its IDs. */
	name: string;
	/** The listings every channel of this source has, in the order a scan reads them. */
	listings: readonly ChannelListing[];
	/** Whether a link with this host belongs to the source. */
	recognises(link: Split): boolean;
	/** One word of an add-to-queue or subscribe input: a link the source recognises or one of its stored IDs. */
	parseLink(word: string, link: Split, resolveChannel: ResolveChannel): Promise<ParsedUrl>;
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
}>;
