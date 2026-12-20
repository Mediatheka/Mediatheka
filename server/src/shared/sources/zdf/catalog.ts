import { onOrigins } from "../../lib/pinned-fetch.ts";
import { StoredIdError, toNativeId, toStoredId } from "../ids.ts";
import {
	type Catalog,
	type CatalogChannel,
	CatalogError,
	type CatalogVideo,
	type ListingCheck,
	type ListingCursor,
	type ListingOptions,
} from "../source.ts";
import type { Collection, Playable, Season, Video, ZdfClient } from "./client.ts";
import { contentIdOf, expired, expiredBy, zdfDownload } from "./download.ts";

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
 * must agree with it; the listing's channel is the fuller description of the same owner. queued instead is the queue
 * row's view of it, checked the same way except for ZDF's internal ID, which a queue row does not keep; what the
 * answer leaves out now, the queue row still knows.
 */
function describe(found: Video, listed?: CatalogVideo, { queued = false } = {}): CatalogVideo {
	const what = `episode ${found.canonical}`;
	const id = stored(found.canonical, what);
	if (listed && listed.id !== id) throw conflict(what, `lists the episode as ${listed.id}`);
	if (listed && !queued && listedItems.get(listed) !== found.id) {
		throw conflict(what, "lists another item than its page");
	}
	const owner = ownerOf(found);
	if (listed && listed.channel.channel_id !== owner.channel_id) {
		throw conflict(what, `lists the episode under ${listed.channel.channel_id}, its page under ${owner.channel_id}`);
	}
	const kept = queued ? listed?.info.timestamp : undefined;
	const timestamp = epochSeconds(found.editorialDate, what) ?? (typeof kept === "number" ? kept : null);
	if (timestamp === null) throw conflict(what, "names no broadcast date");
	const visibleTo = found.availability?.vod?.visibleTo;
	// The episode's own numbers only, so an episode reads the same whether a listing or its link found it first; an
	// answer silent about them leaves a queue row's numbers as they were.
	const keptNumber = (key: "season" | "episode") => {
		const value = queued ? listed?.metadata[key] : null;
		return typeof value === "number" ? value : null;
	};
	const season = found.episodeInfo?.seasonNumber ?? keptNumber("season");
	const episode = found.episodeInfo?.episodeNumber ?? keptNumber("episode");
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
			description:
				found.leadParagraph?.trim() ||
				found.teaser?.description?.trim() ||
				(queued ? (listed?.metadata.description ?? null) : null),
			season,
			episode,
			variant: "standard",
			// What the episode page states as "Verfügbar bis" and as its schema.org expiry; null where it states none.
			// An answer silent about it leaves a queue row's end as it was.
			available_until:
				queued && visibleTo === undefined ? (listed?.metadata.available_until ?? null) : epochSeconds(visibleTo, what),
		},
		channel: listed?.channel ?? owner,
	};
}

const newestFirst = (a: CatalogVideo, b: CatalogVideo) => Number(b.info.timestamp) - Number(a.info.timestamp);

/** A place in a check's reading order: a season in the order read (newest number first), a page from its end. */
type Place = { season: number; page: number };

export function createZdfCatalog(client: ZdfClient, now: () => number = Date.now): Catalog {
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

	/**
	 * A subscription's check for new episodes, bounded by check. ZDF files a show's episodes under seasons, years for
	 * most shows, names them in no fixed order and lists each one oldest first in pages of up to 100. A check reads
	 * the seasons by their number, the newest first, and each from its newest page back: first the newest pages while
	 * they hold new wanted episodes (with a limit, until it has that many), on into older seasons, then older pages
	 * from the check's cursor. The cursor names a season by its number and a page counted from that season's newest
	 * end, so neither a new season nor new episodes move it past pages it has not read. No order within a page is
	 * relied on: what a check finds is sorted by broadcast time, and what it leaves unread the next one reads.
	 *
	 * The budget of a check is one show (collection) request, which listing makes before it, plus at most check.pages
	 * season-page requests (4, 8 in a full pass), plus at most check.episodes (24) episode requests, which the queue
	 * makes for the new episodes it takes. Renewing the API token and resolving a show's former slug can add requests
	 * beyond it.
	 */
	async function checkOf(
		show: Collection,
		channel: CatalogChannel,
		seasons: readonly Season[],
		{
			limit,
			known,
			wanted,
			check,
		}: { limit: number | null; known: ReadonlySet<string>; wanted: boolean; check: ListingCheck },
	): Promise<{ videos: CatalogVideo[]; cursor: ListingCursor | null }> {
		// A season without episodes has no page to read.
		const order = seasons.filter((node) => node.countEpisodes > 0).sort((a, b) => b.number - a.number);
		const found = new Map<string, CatalogVideo>();
		let pages = 0;
		/** Reads the page at a place; answers how many new wanted episodes it held and the place after it. */
		async function read(at: Place): Promise<{ fresh: number; next: Place }> {
			const season = order[at.season] as Season;
			if (pages > 0) await check.pause();
			pages += 1;
			const { videos, last } = await client.seasonPage(show.canonical, season, at.page);
			let fresh = 0;
			for (const listed of videos) {
				if (!published(listed, `episode ${listed.canonical}`)) continue;
				const video = listedVideo(listed, show, season, channel);
				if (found.has(video.id)) throw conflict(`episode ${video.id}`, "lists the episode in two seasons");
				if (!wanted) continue;
				found.set(video.id, video);
				if (!known.has(video.id)) fresh += 1;
			}
			return { fresh, next: last ? { season: at.season + 1, page: 0 } : { season: at.season, page: at.page + 1 } };
		}
		let newest: Place = { season: 0, page: 0 };
		while (newest.season < order.length && pages < check.pages) {
			const { fresh, next } = await read(newest);
			newest = next;
			// Reserve a request for the cursor even when every newest page has unfamiliar episodes.
			if (!(pages < check.pages - 1 && (limit ? found.size < limit : fresh > 0))) break;
		}
		// The cursor's season, or the next older one listed; a season older than all of them starts from the top.
		const resumed = check.cursor;
		const index = resumed === null ? -1 : order.findIndex((node) => node.number <= resumed.listing);
		let at: Place =
			resumed === null || index < 0
				? { season: 0, page: 0 }
				: { season: index, page: order[index]?.number === resumed.listing ? resumed.page : 0 };
		// The newest pages were just read; the deeper pass goes on behind them.
		if (at.season < newest.season || (at.season === newest.season && at.page < newest.page)) at = newest;
		while (at.season < order.length && pages < check.pages) at = (await read(at)).next;
		const videos = [...found.values()].sort(newestFirst);
		const season = order[at.season];
		return {
			videos: limit ? videos.slice(0, limit) : videos,
			cursor: season ? { listing: season.number, page: at.page } : null,
		};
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

		async listing(
			channelId,
			{ limit = null, season = null, variants = null, known = null, check = null }: ListingOptions = {},
		) {
			const nativeId = toNativeId(channelId);
			refuseBroadcaster(nativeId);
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
			if (check && season === null) {
				const checked = await checkOf(show, channel, seasons, { limit, known: known ?? new Set(), wanted, check });
				return { channel, ...checked };
			}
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

		async download(videoId, queued) {
			const nativeId = toNativeId(videoId);
			refuseBroadcaster(nativeId);
			let found: Playable;
			try {
				found = await client.playable(nativeId);
			} catch (error) {
				// ZDF answers "not found" for an episode that left the Mediathek.
				if (error instanceof CatalogError && error.reason === "unavailable") return expired(videoId);
				throw error;
			}
			// An end date it states, once passed, refuses the episode even when ZDF already sends no video for it;
			// the answer still has to be this episode.
			const described = describe(found, queued, { queued: true });
			const until = described.metadata.available_until;
			const ended = expiredBy(typeof until === "number" ? until : null, now());
			if (ended) return ended;
			if (!published(found, `episode ${found.canonical}`)) {
				throw new CatalogError(`ZDF Mediathek offers no video of episode ${found.canonical} now`, "unavailable");
			}
			// Without it nothing proves that yt-dlp downloaded this episode.
			const contentId = contentIdOf(found);
			if (contentId === null) {
				throw new CatalogError(`ZDF Mediathek sent no content ID for episode ${nativeId}`, "incomplete");
			}
			return zdfDownload(videoId, found, described, contentId, now);
		},

		async availability(videoId) {
			const nativeId = toNativeId(videoId);
			refuseBroadcaster(nativeId);
			let found: Video;
			try {
				found = await client.video(nativeId);
			} catch (error) {
				// Only ZDF's own "not found" says that an episode has left; nothing else does.
				if (error instanceof CatalogError && error.reason === "unavailable") return "gone";
				throw error;
			}
			// The end date it states is read as strictly as anywhere, and a passed one says the episode has left even
			// when ZDF already sends no video for it. Otherwise an answer without a video to play says neither.
			const what = `episode ${found.canonical}`;
			const until = epochSeconds(found.availability?.vod?.visibleTo, what);
			if (until !== null && until * 1000 <= now()) {
				stored(found.canonical, what);
				return "gone";
			}
			if (!published(found, what)) {
				throw new CatalogError(`ZDF Mediathek names no video of episode ${found.canonical}`, "incomplete");
			}
			describe(found);
			return "offered";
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
