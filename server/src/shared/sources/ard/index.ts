import { toNativeId } from "../ids.ts";
import type { Source } from "../source.ts";
import { ARD, ARTWORK_ORIGINS, createArdCatalog, isBroadcasterId, VARIANTS } from "./catalog.ts";
import { createArdClient } from "./client.ts";
import { isArdHost, parseArdLink, videoIdOfArdUrl, WEB } from "./links.ts";

// ARD Mediathek, the media library of Germany's public broadcasters. Its API, not yt-dlp, names the IDs and
// metadata: yt-dlp resolves a single episode to a numeric ID of its own, while listings and links use the base64 ID
// that is stored here as "ard.<id>".

const ID = /^ard\.[A-Za-z0-9_-]+$/;

// A show is subscribed like a YouTube channel; a broadcaster has nothing to check. An episode ID says nothing about
// its owner without asking ARD, which the subscribe task does before it changes anything.
function subscriptionRefusal(channelId: string): string | null {
	if (isBroadcasterId(toNativeId(channelId))) {
		return "An ARD broadcaster channel only collects the one-off films added to the archive and has no listing to subscribe to; follow it instead.";
	}
	return null;
}

export const ard = {
	name: ARD,
	listings: ["videos"],
	recognises: isArdHost,
	parseLink: (word, link, _resolveChannel, resolveKind) => parseArdLink(word, link, resolveKind),
	// yt-dlp downloads an episode from its page, without the YouTube session; the catalog checks it first.
	downloads: true,
	artworkOrigins: ARTWORK_ORIGINS,
	isChannelId: (id) => ID.test(id),
	isVideoId: (id) => ID.test(id),
	// A broadcaster has no page of its own; its films link to their episode pages.
	channelUrl: (channelId) =>
		isBroadcasterId(toNativeId(channelId)) ? `${WEB}/` : `${WEB}/sendung/${toNativeId(channelId)}`,
	channelPageUrl: (channelId) =>
		isBroadcasterId(toNativeId(channelId)) ? null : `${WEB}/sendung/${toNativeId(channelId)}`,
	videoUrl: (videoId) => `${WEB}/video/${toNativeId(videoId)}`,
	videoIdOfUrl: videoIdOfArdUrl,
	catalog: createArdCatalog(createArdClient({ fetch: (url, init) => fetch(url, init) })),
	subscriptionRefusal,
	// A subscription queues the standard episodes; the others are separate episodes, switched on per show.
	variants: VARIANTS,
} satisfies Source;
