import { toNativeId } from "../ids.ts";
import type { Source } from "../source.ts";
import { ARTWORK_ORIGINS, BROADCASTER_ID, createZdfCatalog, isBroadcasterId, VARIANTS, ZDF } from "./catalog.ts";
import { createZdfClient, NATIVE_ID } from "./client.ts";
import { AUDIO_DESCRIPTION_OVERRIDE } from "./download.ts";
import { isZdfHost, parseZdfLink, videoIdOfZdfUrl, WEB } from "./links.ts";

// ZDF Mediathek. Its GraphQL API, not yt-dlp, names the IDs and metadata, as for ARD: only it says when an episode
// leaves the Mediathek and which show a film belongs to. A show or episode is stored as "zdf.<slug>", the slug of its
// page, which is also the ID yt-dlp gives the episode.

const SLUG_ID = new RegExp(`^${ZDF}\\.${NATIVE_ID.source.slice(1)}`);

// A show is subscribed like a YouTube channel; the broadcaster has nothing to check. An episode ID says nothing
// about its owner without asking ZDF, which the subscribe task does before it changes anything.
function subscriptionRefusal(channelId: string): string | null {
	if (isBroadcasterId(toNativeId(channelId))) {
		return "The ZDF broadcaster channel only collects the one-off films added to the archive and has no listing to subscribe to; follow it instead.";
	}
	return null;
}

export const zdf = {
	name: ZDF,
	listings: ["videos"],
	recognises: isZdfHost,
	parseLink: (word, link, _resolveChannel, resolveKind) => parseZdfLink(word, link, resolveKind),
	// yt-dlp downloads an episode from its page, without the YouTube session; the catalog checks it first and keeps
	// the download to the episode's standard rendition.
	downloads: true,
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
	// Audio description and sign language are renditions of the same episode, not episodes a subscription chooses:
	// the show's switch decides the sound its downloads take, and an episode downloaded with the described sound is
	// still the standard episode its listing names.
	variants: VARIANTS,
	renditionOf: { audio_description: "standard" },
	channelOverrides: [AUDIO_DESCRIPTION_OVERRIDE],
} satisfies Source;
