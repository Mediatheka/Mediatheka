import { toNativeId } from "../ids.ts";
import type { Source } from "../source.ts";
import { ARTWORK_ORIGINS, BROADCASTER_ID, createZdfCatalog, isBroadcasterId, VARIANTS, ZDF } from "./catalog.ts";
import { createZdfClient, NATIVE_ID } from "./client.ts";
import { isZdfHost, parseZdfLink, videoIdOfZdfUrl, WEB } from "./links.ts";

// ZDF Mediathek. Its GraphQL API, not yt-dlp, names the IDs and metadata, as for ARD: only it says when an episode
// leaves the Mediathek and which show a film belongs to. A show or episode is stored as "zdf.<slug>", the slug of its
// page, which is also the ID yt-dlp gives the episode.

const SLUG_ID = new RegExp(`^${ZDF}\\.${NATIVE_ID.source.slice(1)}`);

// Nothing of ZDF is subscribed yet: a show's scheduled check needs bounds of its own, and its episodes cannot be
// downloaded yet. A broadcaster has nothing to check at all. An episode ID says nothing about its owner without
// asking ZDF, which the subscribe task does before it changes anything.
function subscriptionRefusal(channelId: string): string | null {
	if (isBroadcasterId(toNativeId(channelId))) {
		return "The ZDF broadcaster channel only collects the one-off films added to the archive and has no listing to subscribe to; follow it instead.";
	}
	return "Subscriptions to ZDF Mediathek shows are not available yet.";
}

export const zdf = {
	name: ZDF,
	listings: ["videos"],
	recognises: isZdfHost,
	parseLink: (word, link, _resolveChannel, resolveKind) => parseZdfLink(word, link, resolveKind),
	// Downloading comes with the choice between ZDF's renditions; until then queue rows wait in the queue.
	downloads: false,
	artworkOrigins: ARTWORK_ORIGINS,
	isChannelId: (id) => SLUG_ID.test(id) || id === `${ZDF}.${BROADCASTER_ID}`,
	isVideoId: (id) => SLUG_ID.test(id),
	// ZDF redirects a bare slug to the page of its show or episode, whatever category the show is filed under.
	channelUrl: (channelId) => (isBroadcasterId(toNativeId(channelId)) ? `${WEB}/` : `${WEB}/${toNativeId(channelId)}`),
	channelPageUrl: (channelId) => (isBroadcasterId(toNativeId(channelId)) ? null : `${WEB}/${toNativeId(channelId)}`),
	videoUrl: (videoId) => `${WEB}/video/${toNativeId(videoId)}`,
	videoIdOfUrl: videoIdOfZdfUrl,
	catalog: createZdfCatalog(createZdfClient({ fetch: (url, init) => fetch(url, init) })),
	subscriptionRefusal,
	variants: VARIANTS,
} satisfies Source;
