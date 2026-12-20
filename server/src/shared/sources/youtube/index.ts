import type { Source } from "../source.ts";
import { copyOwner, filmsId, nativeVideo, playlistId } from "./library.ts";
import { BASE, isYoutubeHost, parseYoutubeLink } from "./links.ts";

// YouTube, the first source: its IDs are stored as they are and name the media folders and files.

const CHANNEL_ID = /^UC[A-Za-z0-9_-]{22}$/;
const VIDEO_ID = /^[A-Za-z0-9_-]{11}$/;

/** Python's urllib.parse.quote(value, safe=""). */
function quote(value: string): string {
	return encodeURIComponent(value).replace(/[!'()*]/g, (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`);
}

/** watch_video_id: the v of a plain watch link; anything else, credentials included, names no video. */
function videoIdOfUrl(url: string): string | null {
	try {
		const parsed = new URL(url);
		if (
			parsed.username ||
			parsed.password ||
			!["https:", "http:"].includes(parsed.protocol) ||
			!["www.youtube.com", "youtube.com"].includes(parsed.host) ||
			parsed.pathname !== "/watch"
		) {
			return null;
		}
		const values = parsed.searchParams.getAll("v");
		return values.length === 1 && VIDEO_ID.test(values[0] as string) ? (values[0] as string) : null;
	} catch {
		return null;
	}
}

/** helper.is_shorts: a shorts URL that answers 200 is a short; any error means a regular video. */
async function isShort(videoId: string): Promise<boolean> {
	try {
		const response = await fetch(`${BASE}shorts/${videoId}`, {
			method: "HEAD",
			headers: { cookie: "SOCS=CAI" },
			redirect: "manual",
			signal: AbortSignal.timeout(10_000),
		});
		return response.status === 200;
	} catch {
		return false;
	}
}

export const youtube = {
	name: "youtube",
	listings: ["videos", "streams", "shorts"],
	recognises: isYoutubeHost,
	parseLink: parseYoutubeLink,
	downloads: true,
	ytdlpSession: true,
	sponsorBlock: true,
	subscriptionRefusal: (id) =>
		id === filmsId || copyOwner(id) === filmsId ? "YouTube films have no playlist to subscribe to." : null,
	// yt-dlp takes a bare YouTube ID as the video.
	downloadTarget: (videoId) => nativeVideo(videoId),
	isChannelId: (id) => id === filmsId || !!playlistId(id) || CHANNEL_ID.test(id),
	isVideoId: (id) => VIDEO_ID.test(nativeVideo(id)),
	channelUrl: (channelId, listing) =>
		playlistId(channelId)
			? `${BASE}playlist?list=${playlistId(channelId)}`
			: `${BASE}channel/${channelId}${listing ? `/${listing}` : ""}`,
	videoUrl: (videoId) => `${BASE}watch?v=${nativeVideo(videoId)}`,
	videoIdOfUrl,
	playlistUrl: (playlistId) => `${BASE}playlist?list=${playlistId}`,
	channelPlaylistsUrl: (channelId) => `${BASE}channel/${channelId}/playlists?view=1&sort=dd&shelf_id=0`,
	podcastsUrl: (channelId) => `${BASE}channel/${quote(channelId)}/podcasts`,
	isShort,
} satisfies Source;

/** _extract_id_from_filename: "[<id>]" or the last eleven characters of a file name without extension. */
export function videoIdInFilename(base: string): string | null {
	const bracketed = /\[([a-zA-Z0-9_-]{11})\]$/.exec(base);
	if (bracketed) return bracketed[1] as string;
	const plain = /([a-zA-Z0-9_-]{11})$/.exec(base);
	return plain ? (plain[1] as string) : null;
}
