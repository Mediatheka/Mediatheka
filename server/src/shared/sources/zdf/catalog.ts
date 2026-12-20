import { onOrigins } from "../../lib/pinned-fetch.ts";
import { StoredIdError, toNativeId, toStoredId } from "../ids.ts";
import { type Catalog, type CatalogChannel, CatalogError, type CatalogVideo, type ListingOptions } from "../source.ts";
import type { Collection, Season, Video, ZdfClient } from "./client.ts";

// ZDF's shows, films and episodes in the archive's terms. A show (any collection with seasons) is a channel and its
// seasons are the years or seasons ZDF files its episodes under. A one-off film (a collection of type MOVIE, or a
// video in no collection) is filed under the broadcaster channel "ZDF" instead, so the film's one-item collection
// never becomes a channel. Audio description and sign language are renditions of the same episode at ZDF, not
// episodes of their own, so every episode is the standard variant.
//
// An episode reads the same whichever way it is reached, through its show's listing or by its own link: the listing
// and the episode's own answer come from the same fields, and what the listing says is checked against the episode,
// never preferred. Answers that contradict each other fail instead of being stored.

export const ZDF = "zdf";

/** Where ZDF's artwork comes from: its own assets and its programme guide's images, as the recorded answers name. */
export const ARTWORK_ORIGINS = ["https://www.zdf.de", "https://epg-image.zdf.de"] as const;

export const VARIANTS = ["standard"] as const;

/** The one broadcaster channel, under an ID no ZDF canonical can have (canonicals hold no underscore). */
export const BROADCASTER_ID = "broadcaster_zdf";
const BROADCASTER_NAME = "ZDF";
const MOVIE = "MOVIE";
// What a listed video with no medium yet is: announced, not yet published. A later listing finds it.
const NO_VIDEO = "NOVIDEO";
// ZDF's times carry their zone, with up to six fractional digits; a time without its zone is not taken for local time.
const ZONED_TIME = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,9})?(?:Z|([+-])(\d{2}):(\d{2}))$/;

export function isBroadcasterId(nativeId: string): boolean {
	return nativeId === BROADCASTER_ID;
}

function conflict(what: string, detail: string): CatalogError {
	return new CatalogError(`ZDF Mediathek ${detail} for ${what}`, "incomplete");
}

function stored(nativeId: string, what: string): string {
	try {
		return toStoredId(ZDF, nativeId);
	} catch (error) {
		if (error instanceof StoredIdError) throw conflict(what, `named an ID that cannot be stored: ${error.message}`);
		throw error;
	}
}

/** An artwork URL on ZDF's origins; artwork elsewhere is dropped, not fetched. */
function imageUrl(url: string | null | undefined): string | null {
	return url && onOrigins(url, ARTWORK_ORIGINS) ? url : null;
}

/** Epoch seconds of a time with its zone; null only for a missing time, a malformed one fails. */
export function epochSeconds(value: string | null | undefined, what: string): number | null {
	if (value === null || value === undefined) return null;
	const parts = ZONED_TIME.exec(value);
	const [year, month, day, hour, minute, second] = (parts ?? []).slice(1, 7).map(Number);
	const [offsetHours, offsetMinutes] = parts?.[8] === undefined ? [0, 0] : [Number(parts[8]), Number(parts[9])];
	// Date.parse rolls an impossible date over (February 30 becomes March 2), so every component is checked.
	const calendar = parts && new Date(Date.UTC(year as number, (month as number) - 1, day as number));
	const valid =
		calendar !== null &&
		calendar.getUTCFullYear() === year &&
		calendar.getUTCMonth() === (month as number) - 1 &&
		calendar.getUTCDate() === day &&
		(hour as number) < 24 &&
		(minute as number) < 60 &&
		(second as number) < 60 &&
		offsetHours < 24 &&
		offsetMinutes < 60;
	const time = valid ? Date.parse(value) : Number.NaN;
	if (!Number.isFinite(time)) throw conflict(what, `sent the malformed time ${JSON.stringify(value)}`);
	return Math.trunc(time / 1000);
}

/** The art keys of channel_data, each only when ZDF has the picture. */
function art(urls: { thumb: string | null; tvart: string | null; banner: string | null }): Record<string, string> {
	const keys = { channel_thumb_url: urls.thumb, channel_tvart_url: urls.tvart, channel_banner_url: urls.banner };
	return Object.fromEntries(Object.entries(keys).filter((entry): entry is [string, string] => entry[1] !== null));
}

export function showChannel(show: Collection): CatalogChannel {
	const layouts = show.imageWithoutLogo?.layouts ?? {};
	return {
		channel_id: stored(show.canonical, `show ${show.canonical}`),
		channel_name: show.title,
		channel_description: show.infoText?.trim() || null,
		channel_tags: [],
		channel_tabs: ["videos"],
		...art({
			thumb: imageUrl(layouts.dim1200X1200),
			tvart: imageUrl(layouts.dim1920X1080),
			banner: imageUrl(layouts.dim1500X600),
		}),
		channel_kind: "show",
		channel_show_type: show.collectionType,
		channel_publisher: { id: null, name: show.contentOwner?.title?.trim() || null, partner: null },
	};
}

export function broadcasterChannel(): CatalogChannel {
	return {
		channel_id: `${ZDF}.${BROADCASTER_ID}`,
		channel_name: BROADCASTER_NAME,
		channel_description: null,
		channel_tags: [],
		// A broadcaster has no listing of its own: it only collects the one-off films added to the archive.
		channel_tabs: [],
		channel_kind: "broadcaster",
		channel_publisher: { id: null, name: BROADCASTER_NAME, partner: null },
	};
}

/**
 * Whether a video is published (true) or only announced (false): ZDF marks an announced one as having no video and
 * lists no medium for it. A published one without a medium to play is an incomplete answer, never left for later.
 */
function published(found: Video, what: string): boolean {
	if (found.currentMediaType === NO_VIDEO && found.currentMedia.nodes.length === 0) return false;
	if (!found.currentMedia.nodes.some((node) => node.duration != null)) {
		throw conflict(what, "sent a published episode without a playable video");
	}
	return true;
}

/**
 * ZDF's internal ID of each video a listing described, so its own page can be checked to name the same item: two
 * answers can agree on the slug, owner and numbers and still describe different items.
 */
const listedItems = new WeakMap<CatalogVideo, string>();

function listedAs(video: CatalogVideo, found: Video): CatalogVideo {
	listedItems.set(video, found.id);
	return video;
}

/** The channel a video's own answer files it under: its show, or the broadcaster for a film. */
function ownerOf(found: Video): CatalogChannel {
	const show = found.smartCollection;
	if (!show || show.collectionType === MOVIE) return broadcasterChannel();
	return { channel_id: stored(show.canonical, `episode ${found.canonical}`), channel_name: show.title };
}

/**
 * A video in the archive's terms, as one answer (found) describes it. listed is what a listing said of it, which
 * must agree with it; the listing's channel is the fuller description of the same owner.
 */
function describe(found: Video, listed?: CatalogVideo): CatalogVideo {
	const what = `episode ${found.canonical}`;
	const id = stored(found.canonical, what);
	if (listed && listed.id !== id) throw conflict(what, `lists the episode as ${listed.id}`);
	if (listed && listedItems.get(listed) !== found.id) throw conflict(what, "lists another item than its page");
	const owner = ownerOf(found);
	if (listed && listed.channel.channel_id !== owner.channel_id) {
		throw conflict(what, `lists the episode under ${listed.channel.channel_id}, its page under ${owner.channel_id}`);
	}
	const timestamp = epochSeconds(found.editorialDate, what);
	if (timestamp === null) throw conflict(what, "names no broadcast date");
	// The episode's own numbers only, so an episode reads the same whether a listing or its link found it first.
	const season = found.episodeInfo?.seasonNumber ?? null;
	const episode = found.episodeInfo?.episodeNumber ?? null;
	for (const [key, own] of [
		["season", season],
		["episode", episode],
	] as const) {
		const fromList = listed?.metadata[key] ?? null;
		if (fromList !== null && own !== null && fromList !== own) {
			throw conflict(what, `lists the episode as ${key} ${fromList}, its page as ${key} ${own}`);
		}
	}
	// The regular rendition's length; the sign-language one has the same in every recorded answer.
	const media = found.currentMedia.nodes.filter((node) => node.duration != null);
	const duration = (media.find((node) => node.vodMediaType === "DEFAULT") ?? media[0])?.duration ?? 0;
	return {
		id,
		info: {
			id,
			title: found.title,
			channel_id: owner.channel_id,
			channel: listed?.channel.channel_name ?? owner.channel_name,
			duration: Math.round(duration),
			timestamp,
			thumbnail: imageUrl(found.teaser?.imageWithoutLogo?.layouts?.dim1920X1080),
			vid_type: "videos",
		},
		metadata: {
			description: found.leadParagraph?.trim() || found.teaser?.description?.trim() || null,
			season,
			episode,
			variant: "standard",
			// What the episode page states as "Verfügbar bis" and as its schema.org expiry; null where it states none.
			available_until: epochSeconds(found.availability?.vod?.visibleTo, what),
		},
		channel: listed?.channel ?? owner,
	};
}

const newestFirst = (a: CatalogVideo, b: CatalogVideo) => Number(b.info.timestamp) - Number(a.info.timestamp);

export function createZdfCatalog(client: ZdfClient): Catalog {
	function refuseBroadcaster(nativeId: string): void {
		if (isBroadcasterId(nativeId)) {
			throw new CatalogError(
				"ZDF is the broadcaster channel, which lists no episodes of its own; add its films by their links",
				"unavailable",
			);
		}
	}

	/** A listed video of a show, checked against the show and season it was listed under. */
	function listedVideo(found: Video, show: Collection, season: Season, channel: CatalogChannel): CatalogVideo {
		const what = `episode ${found.canonical} of show ${show.canonical}`;
		if (found.smartCollection?.canonical !== show.canonical) {
			throw conflict(what, `lists an episode of ${found.smartCollection?.canonical ?? "no show"}`);
		}
		const own = found.episodeInfo?.seasonNumber ?? null;
		if (own !== null && own !== season.number) throw conflict(what, `lists season ${own} as season ${season.number}`);
		return listedAs({ ...describe(found), channel }, found);
	}

	/** The film a film's collection holds, filed under the broadcaster. */
	function filmOf(show: Collection): CatalogVideo {
		const film = show.video;
		if (!film) throw conflict(`film ${show.canonical}`, "names no video of the film");
		if (film.smartCollection?.canonical !== show.canonical) {
			throw conflict(`film ${show.canonical}`, `names the video of ${film.smartCollection?.canonical ?? "no film"}`);
		}
		if (!published(film, `episode ${film.canonical}`)) {
			throw new CatalogError(`ZDF Mediathek offers no video of film ${show.canonical} yet`, "unavailable");
		}
		return listedAs(describe(film), film);
	}

	return {
		async channel(channelId) {
			const nativeId = toNativeId(channelId);
			if (isBroadcasterId(nativeId)) return null;
			const show = await client.collection(nativeId);
			if (show.collectionType === MOVIE) {
				throw new CatalogError(`ZDF show ${nativeId} is a one-off film, filed under the broadcaster ZDF`, "incomplete");
			}
			return showChannel(show);
		},

		async listing(channelId, { limit = null, season = null, variants = null, check = null }: ListingOptions = {}) {
			const nativeId = toNativeId(channelId);
			refuseBroadcaster(nativeId);
			// Subscriptions of ZDF shows are refused before they get here; a check would need bounds of its own.
			if (check) throw new CatalogError("ZDF Mediathek shows cannot be checked by a subscription yet", "unavailable");
			const show = await client.collection(nativeId);
			const wanted = variants === null || variants.includes("standard");
			if (show.collectionType === MOVIE) {
				if (season !== null) {
					throw new CatalogError(`ZDF Mediathek lists no season ${season} of film ${show.canonical}`, "unavailable");
				}
				return { channel: null, videos: wanted ? [filmOf(show)] : [] };
			}
			if (!show.seasons) throw conflict(`show ${show.canonical}`, "names no listing of its episodes");
			const channel = showChannel(show);
			const seasons = show.seasons.nodes.map((node, index) => ({ index, ...node }));
			const numbers = new Set(seasons.map((node) => node.number));
			if (numbers.size !== seasons.length) throw conflict(`show ${show.canonical}`, "lists a season twice");
			const chosen = seasons.filter((node) => season === null || node.number === season);
			if (season !== null && chosen.length === 0) {
				throw new CatalogError(`ZDF Mediathek lists no season ${season} of show ${show.canonical}`, "unavailable");
			}
			const videos = new Map<string, CatalogVideo>();
			for (const node of chosen) {
				for (const found of await client.season(show.canonical, node)) {
					if (!published(found, `episode ${found.canonical}`)) continue;
					const listed = listedVideo(found, show, node, channel);
					if (videos.has(listed.id)) throw conflict(`episode ${listed.id}`, "lists the episode in two seasons");
					videos.set(listed.id, listed);
				}
			}
			const newest = wanted ? [...videos.values()].sort(newestFirst) : [];
			return { channel, videos: limit ? newest.slice(0, limit) : newest };
		},

		async video(videoId, listed) {
			const nativeId = toNativeId(videoId);
			refuseBroadcaster(nativeId);
			const found = await client.video(nativeId);
			if (!published(found, `episode ${found.canonical}`)) {
				throw new CatalogError(`ZDF Mediathek offers no video of episode ${found.canonical} yet`, "unavailable");
			}
			return describe(found, listed);
		},

		async kindOf(id) {
			const nativeId = toNativeId(id);
			if (isBroadcasterId(nativeId)) return "channel";
			try {
				await client.video(nativeId);
				return "video";
			} catch (error) {
				if (!(error instanceof CatalogError) || error.reason !== "unavailable") throw error;
			}
			try {
				await client.collection(nativeId);
				return "channel";
			} catch (error) {
				if (!(error instanceof CatalogError) || error.reason !== "unavailable") throw error;
				throw new CatalogError(`ZDF Mediathek has no show or episode ${nativeId}`, "unavailable");
			}
		},
	};
}
