import type { Json } from "../../lib/drf-fields.ts";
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
import { type ArdClient, type Grouping, ORIGIN, type Player, type PublicationService, type Teaser } from "./client.ts";
import { ardDownload, expired, refusalOfPage } from "./download.ts";

// ARD's shows, broadcasters and episodes in the archive's terms. A show is a channel. A one-off film (a show of type
// SINGLE) is filed under its broadcaster instead: one channel per publication service, named after it, so the film's
// one-item show never becomes a channel. Variants (audio description, original version, sign language) are episodes
// of their own with their own IDs; each records which variant it is.
//
// An episode reads the same whichever way it is reached, through its show's listing or by its own link: its owner,
// variant and season follow from what both ways see (its page, its ID and title), and what only a listing says is
// checked against them, never preferred. Answers that contradict each other fail instead of being stored.

export const ARD = "ard";

/** Where ARD's artwork comes from; the recorded answers name no other host. */
export const ARTWORK_ORIGINS = [ORIGIN] as const;

export const VARIANTS = [
	"standard",
	"audio_description",
	"original_version",
	"original_with_subtitles",
	"sign_language",
] as const;
export type Variant = (typeof VARIANTS)[number];

// Image URLs name the width they are rendered at as a placeholder.
const IMAGE_WIDTH = "1920";
// The last path segment of a variant's crid, as the recorded variants carry them.
const ID_SUFFIXES: Record<string, Variant> = {
	audiodeskription: "audio_description",
	originalversion: "original_version",
	gebaerdensprache: "sign_language",
};
// The marker ARD appends to a variant's title: "(Audiodeskription)", "(OV)" and "(mit Gebärdensprache)" are
// recorded; "(OmU)" for the original with subtitles is assumed from ARD's usage, no recorded episode has one.
const TITLE_MARKERS: readonly [RegExp, Variant][] = [
	[/\((?:mit )?Audiodeskription\)/i, "audio_description"],
	[/\((?:OmU|Originalversion mit Untertiteln?|Original mit Untertiteln?)\)/i, "original_with_subtitles"],
	[/\((?:OV|Originalversion|Originalfassung)\)/i, "original_version"],
	[/\((?:mit )?Gebärdensprache\)/i, "sign_language"],
];
const SEASON_EPISODE = /\(S(\d+)\/E(\d+)\)/;
// Every time in the recorded answers is UTC with its "Z"; a time without its zone is not taken for local time.
const ZONED_TIME = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,9})?(?:Z|[+-](\d{2}):(\d{2}))$/;
const BROADCASTER = /^organization_[A-Za-z0-9]+$/;

/** The text an ARD ID encodes (base64url, usually a crid:// URI), or null when it encodes none. */
export function decoded(nativeId: string): string | null {
	try {
		return atob(nativeId.replaceAll("-", "+").replaceAll("_", "/"));
	} catch {
		return null;
	}
}

/** Broadcaster channels are stored under their publication service's ID, which encodes "organization_<name>". */
export function isBroadcasterId(nativeId: string): boolean {
	return BROADCASTER.test(decoded(nativeId) ?? "");
}

/** Whether an ID is shaped like a publication service's, valid or not; no show or episode is. */
export function looksLikeBroadcasterId(nativeId: string): boolean {
	return decoded(nativeId)?.startsWith("organization_") ?? false;
}

function conflict(what: string, detail: string): CatalogError {
	return new CatalogError(`ARD Mediathek ${detail} for ${what}`, "incomplete");
}

/** Original with subtitles is an original version too; any other pair of different variants contradicts. */
function compatible(general: Variant, specific: Variant): boolean {
	return general === specific || (general === "original_version" && specific === "original_with_subtitles");
}

/** The variant an episode's ID and title name, the title being the more specific; null when neither does. */
function variantOf(nativeId: string, title: string, what: string): Variant | null {
	const byId = ID_SUFFIXES[decoded(nativeId)?.split("/").at(-1)?.toLowerCase() ?? ""] ?? null;
	const byTitle = TITLE_MARKERS.find(([marker]) => marker.test(title))?.[1] ?? null;
	if (byId && byTitle && !compatible(byId, byTitle)) {
		throw conflict(what, `names the variant ${byId} by its ID and ${byTitle} by its title`);
	}
	return byTitle ?? byId;
}

/** The variant a listing's flags name; standard for a season listing without flags, null for an all-variant one. */
function variantOfListing(query: URLSearchParams): Variant | null {
	if (query.get("withAudiodescription") === "true") return "audio_description";
	if (query.get("withOriginalWithSubtitle") === "true") return "original_with_subtitles";
	if (query.get("withOriginalversion") === "true") return "original_version";
	return query.get("seasoned") === "true" ? "standard" : null;
}

/** A listing's flags must agree with the variant the episode itself names; they never replace it. */
function checkListedVariant(own: Variant | null, query: URLSearchParams, what: string): void {
	const listed = variantOfListing(query);
	if (!listed || listed === "standard") return;
	if (own === null) throw conflict(what, `lists the episode as ${listed}, which neither its ID nor title says`);
	if (!compatible(own, listed) && !compatible(listed, own)) {
		throw conflict(what, `lists the episode as ${listed}, its ID or title says ${own}`);
	}
}

function seasonOfListing(query: URLSearchParams): number | null {
	const season = query.get("seasonNumber") ?? "";
	return query.get("seasoned") === "true" && /^\d+$/.test(season) ? Number(season) : null;
}

/** Season and episode as ARD writes them into titles, "(S01/E02)". */
function numbersOfTitle(title: string): { season: number | null; episode: number | null } {
	const match = SEASON_EPISODE.exec(title);
	return match ? { season: Number(match[1]), episode: Number(match[2]) } : { season: null, episode: null };
}

/** An artwork URL on ARD's own origin with its width filled in; artwork elsewhere is dropped, not fetched. */
function imageUrl(image: { src: string } | null | undefined): string | null {
	if (!image?.src) return null;
	const url = image.src.replaceAll("{width}", IMAGE_WIDTH);
	return onOrigins(url, ARTWORK_ORIGINS) ? url : null;
}

/** Epoch seconds of a time with its zone; null only for an explicit null, a malformed time fails. */
function epochSeconds(value: string | null | undefined, what: string): number | null {
	if (value === null || value === undefined) return null;
	const parts = ZONED_TIME.exec(value);
	const [year, month, day, hour, minute, second, offsetHours = 0, offsetMinutes = 0] = (parts ?? [])
		.slice(1)
		.map((part) => (part === undefined ? 0 : Number(part)));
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
		(offsetHours as number) < 24 &&
		(offsetMinutes as number) < 60;
	const time = valid ? Date.parse(value) : Number.NaN;
	if (!Number.isFinite(time)) throw conflict(what, `sent the malformed time ${JSON.stringify(value)}`);
	return Math.trunc(time / 1000);
}

/** The art keys of channel_data, each only when ARD has the picture. */
function art(urls: { thumb: string | null; tvart: string | null; banner: string | null }): Record<string, string> {
	const keys = { channel_thumb_url: urls.thumb, channel_tvart_url: urls.tvart, channel_banner_url: urls.banner };
	return Object.fromEntries(Object.entries(keys).filter((entry): entry is [string, string] => entry[1] !== null));
}

function publisher(service: PublicationService): Json {
	return { id: service.id, name: service.name, partner: service.partner ?? null };
}

function stored(nativeId: string, what: string): string {
	try {
		return toStoredId(ARD, nativeId);
	} catch (error) {
		if (error instanceof StoredIdError) throw conflict(what, `named an ID that cannot be stored: ${error.message}`);
		throw error;
	}
}

export function showChannel(show: Grouping): CatalogChannel {
	const images = show.images ?? {};
	return {
		channel_id: stored(show.id, `show ${show.id}`),
		channel_name: show.title,
		channel_description: show.synopsis || null,
		channel_tags: [],
		channel_tabs: ["videos"],
		...art({
			thumb: imageUrl(images.aspect1x1 ?? show.image),
			tvart: imageUrl(images.aspect16x9 ?? show.image),
			banner: imageUrl(images.aspect16x7 ?? show.heroImage),
		}),
		kind: "series",
		channel_show_type: show.coreAssetType,
		channel_publisher: publisher(show.publicationService),
	};
}

export function broadcasterChannel(service: PublicationService | null | undefined, what: string): CatalogChannel {
	if (!service) throw conflict(what, "names no broadcaster");
	if (!isBroadcasterId(service.id)) throw conflict(what, `names the broadcaster ${service.id}, not a valid one`);
	const logo = imageUrl(service.logo);
	return {
		channel_id: stored(service.id, what),
		channel_name: service.name,
		channel_description: null,
		channel_tags: [],
		// A broadcaster has no listing of its own: it only collects the one-off films added to the archive.
		channel_tabs: [],
		...art({ thumb: logo, tvart: logo, banner: null }),
		kind: "films",
		channel_publisher: publisher(service),
	};
}

function video(
	id: string,
	fields: { title: string; timestamp: number | null; duration: number | null | undefined; thumbnail: string | null },
	metadata: CatalogVideo["metadata"],
	channel: CatalogChannel,
): CatalogVideo {
	return {
		id,
		info: {
			id,
			title: fields.title,
			channel_id: channel.channel_id,
			channel: channel.channel_name,
			duration: fields.duration ?? 0,
			...(fields.timestamp === null ? {} : { timestamp: fields.timestamp }),
			thumbnail: fields.thumbnail,
			vid_type: "videos",
		},
		metadata,
		channel,
	};
}

// Trailers are listed among a show's episodes but are none.
function isEpisode(teaser: Teaser): boolean {
	return !teaser.coreAssetType.startsWith("EXTRA_");
}

/** Whether a teaser's show reference, a base64 ID or the crid it encodes, names this show. */
function sameShow(reference: string, showId: string): boolean {
	return reference === showId || reference === decoded(showId);
}

/** The channel an episode's own page files it under: its show, or its broadcaster for a show of type SINGLE. */
function ownerOf(found: Player, what: string): CatalogChannel {
	if (found.show.coreAssetType === "SINGLE") return broadcasterChannel(found.publicationService, what);
	// Only a one-off film is filed under a broadcaster, and then under its publication service, never its show ID.
	if (looksLikeBroadcasterId(found.show.id)) throw conflict(what, `names the broadcaster ${found.show.id} as its show`);
	return { kind: "series", channel_id: stored(found.show.id, what), channel_name: found.show.title };
}

export function createArdCatalog(client: ArdClient, now: () => number = Date.now): Catalog {
	function listedVideo(teaser: Teaser, query: URLSearchParams, show: Grouping, owner: CatalogChannel): CatalogVideo {
		const what = `episode ${teaser.id} of show ${show.id}`;
		const id = stored(teaser.id, what);
		if (teaser.show?.id && !sameShow(teaser.show.id, show.id)) {
			throw conflict(what, `lists an episode of show ${teaser.show.id}`);
		}
		const title = (teaser.longTitle || teaser.mediumTitle || teaser.shortTitle || "").trim();
		if (!title) throw conflict(what, "lists an episode without a title");
		const own = variantOf(teaser.id, title, what);
		checkListedVariant(own, query, what);
		const numbers = numbersOfTitle(title);
		const listedSeason = seasonOfListing(query);
		if (numbers.season !== null && listedSeason !== null && numbers.season !== listedSeason) {
			throw conflict(what, `lists season ${numbers.season} as season ${listedSeason}`);
		}
		return video(
			id,
			{
				title,
				timestamp: epochSeconds(teaser.broadcastedOn, what),
				duration: teaser.duration,
				thumbnail: imageUrl(teaser.images?.aspect16x9),
			},
			{
				season: numbers.season ?? listedSeason,
				episode: numbers.episode,
				variant: own ?? "standard",
				available_until: epochSeconds(teaser.availableTo, what),
			},
			owner,
		);
	}

	/**
	 * The listings of a show, one per widget: every widget of the recorded shows lists episodes. A show without one,
	 * or with a widget whose link is missing or names another listing, is an incomplete answer: dropping that widget
	 * would import the show without the episodes it lists.
	 */
	function listingsOf(show: Grouping): URLSearchParams[] {
		const listing = `${ORIGIN}/page-gateway/widgets/ard/asset/${show.id}?`;
		const queries = show.widgets.flatMap((widget) => {
			const href = widget.links?.self.href;
			if (!href?.startsWith(listing)) throw conflict(`show ${show.id}`, "names an episode list without its listing");
			return [new URLSearchParams(href.slice(listing.length))];
		});
		if (queries.length === 0) throw conflict(`show ${show.id}`, "names no listing of its episodes");
		return queries;
	}

	function refuseBroadcaster(nativeId: string): void {
		if (looksLikeBroadcasterId(nativeId)) {
			throw new CatalogError(
				`${nativeId} is an ARD broadcaster, which lists no episodes of its own; add its films by their links`,
				"unavailable",
			);
		}
	}

	/**
	 * A subscription's check for new episodes, bounded by check: the newest pages of the first listing while they
	 * hold new wanted episodes (with a limit, until it has that many), then older pages from the check's cursor
	 * over the listings in turn. No order of the listing is relied on: what a check finds is sorted by broadcast
	 * time, and what a check leaves unread the next one reads, so a republished or newly wanted episode behind
	 * known pages turns up within a few checks.
	 */
	async function checkOf(
		nativeId: string,
		queries: readonly URLSearchParams[],
		show: Grouping,
		owner: (teaser: Teaser) => CatalogChannel,
		{
			limit,
			known,
			wanted,
			check,
		}: {
			limit: number | null;
			known: ReadonlySet<string>;
			wanted: (video: CatalogVideo) => boolean;
			check: ListingCheck;
		},
	): Promise<{ videos: CatalogVideo[]; cursor: ListingCursor | null }> {
		const found = new Map<string, CatalogVideo>();
		let pages = 0;
		/** Reads one listing from a page while onward allows; answers the page to go on from, null at its end. */
		async function walk(index: number, from: number, onward: (freshOnPage: number) => boolean): Promise<number | null> {
			const query = queries[index] as URLSearchParams;
			if (pages > 0) await check.pause();
			for await (const { page, teasers, last } of client.pages(nativeId, query, from)) {
				pages += 1;
				let freshOnPage = 0;
				for (const teaser of teasers) {
					if (!isEpisode(teaser)) continue;
					const listed = listedVideo(teaser, query, show, owner(teaser));
					if (!wanted(listed) || found.has(listed.id)) continue;
					const isFresh = !known.has(listed.id);
					found.set(listed.id, listed);
					if (isFresh) freshOnPage += 1;
				}
				if (last) return null;
				if (pages >= check.pages || !onward(freshOnPage)) return page + 1;
				await check.pause();
			}
			return null;
		}
		// Reserve a request for the cursor even when every newest page has unfamiliar episodes.
		const newest = await walk(
			0,
			0,
			(freshOnPage) => pages < check.pages - 1 && (limit ? found.size < limit : freshOnPage > 0),
		);
		let at: ListingCursor = check.cursor ?? { listing: 0, page: 0 };
		if (at.listing >= queries.length) at = { listing: 0, page: 0 };
		// The newest pages were just read; the deeper pass goes on behind them.
		if (at.listing === 0)
			at = newest === null ? { listing: 1, page: 0 } : { listing: 0, page: Math.max(at.page, newest) };
		while (at.listing < queries.length && pages < check.pages) {
			const stop = await walk(at.listing, at.page, () => true);
			if (stop !== null) {
				at = { listing: at.listing, page: stop };
				break;
			}
			at = { listing: at.listing + 1, page: 0 };
		}
		const videos = [...found.values()].sort(
			(a, b) =>
				Number(b.info.timestamp ?? Number.NEGATIVE_INFINITY) - Number(a.info.timestamp ?? Number.NEGATIVE_INFINITY),
		);
		return {
			videos: limit ? videos.slice(0, limit) : videos,
			cursor: at.listing < queries.length ? at : null,
		};
	}

	/** An episode as its page (found) describes it, checked against what a listing or the queue said of it. */
	function describe(found: Player, listed?: CatalogVideo): CatalogVideo {
		const what = `episode ${found.id}`;
		const owner = ownerOf(found, what);
		if (listed && listed.channel.channel_id !== owner.channel_id) {
			throw conflict(what, `lists the episode under ${listed.channel.channel_id}, its page under ${owner.channel_id}`);
		}
		const own = variantOf(found.id, found.title, what) ?? "standard";
		if (listed && listed.metadata.variant !== own) {
			throw conflict(what, `lists the episode as ${listed.metadata.variant}, its page as ${own}`);
		}
		const numbers = numbersOfTitle(found.title);
		for (const key of ["season", "episode"] as const) {
			const fromList = listed?.metadata[key] ?? null;
			if (fromList !== null && numbers[key] !== null && fromList !== numbers[key]) {
				throw conflict(what, `lists the episode as ${key} ${fromList}, its page as ${key} ${numbers[key]}`);
			}
		}
		// The page wins where it says something, null included; where it is silent the listing's value stays.
		const timestamp =
			found.broadcastedOn === undefined
				? ((listed?.info.timestamp as number | undefined) ?? null)
				: epochSeconds(found.broadcastedOn, what);
		const availableUntil =
			found.availableTo === undefined
				? (listed?.metadata.available_until ?? null)
				: epochSeconds(found.availableTo, what);
		return video(
			stored(found.id, what),
			{
				title: found.title,
				timestamp,
				duration:
					found.mediaCollection?.embedded?.meta?.durationSeconds ?? (listed?.info.duration as number | undefined),
				thumbnail: imageUrl(found.image),
			},
			{
				description: found.synopsis ?? null,
				season: numbers.season ?? listed?.metadata.season ?? null,
				episode: numbers.episode ?? listed?.metadata.episode ?? null,
				variant: own,
				available_until: availableUntil,
			},
			listed?.channel ?? owner,
		);
	}

	return {
		async channel(channelId) {
			const nativeId = toNativeId(channelId);
			if (isBroadcasterId(nativeId)) return null;
			refuseBroadcaster(nativeId);
			const show = await client.grouping(nativeId);
			if (show.coreAssetType === "SINGLE") {
				throw new CatalogError(`ARD show ${nativeId} is a one-off film, filed under its broadcaster`, "incomplete");
			}
			return showChannel(show);
		},

		async listing(
			channelId,
			{ limit = null, season = null, variants = null, known = null, check = null }: ListingOptions = {},
		) {
			const nativeId = toNativeId(channelId);
			refuseBroadcaster(nativeId);
			const show = await client.grouping(nativeId);
			const single = show.coreAssetType === "SINGLE";
			const channel = single ? null : showChannel(show);
			const owner = (teaser: Teaser) =>
				channel ?? broadcasterChannel(teaser.publicationService ?? show.publicationService, `show ${nativeId}`);
			const wanted = (video: CatalogVideo) => variants === null || variants.includes(String(video.metadata.variant));
			if (check && season === null) {
				// The listing of every episode holds every variant; without one, each listing is read in turn.
				const listings = listingsOf(show);
				const everything = listings.find((query) => variantOfListing(query) === null);
				const checked = await checkOf(nativeId, everything ? [everything] : listings, show, owner, {
					limit,
					known: known ?? new Set(),
					wanted,
					check,
				});
				return { channel, ...checked };
			}
			const queries = listingsOf(show).filter(
				(query) => season === null || query.get("seasoned") !== "true" || seasonOfListing(query) === season,
			);
			const videos = new Map<string, CatalogVideo>();
			for (const query of queries) {
				for (const teaser of await client.listing(nativeId, query)) {
					if (!isEpisode(teaser)) continue;
					const listed = listedVideo(teaser, query, show, owner(teaser));
					// A listing of every season says the season only through titles.
					if (season !== null && listed.metadata.season !== season) continue;
					const known = videos.get(listed.id);
					if (!known) videos.set(listed.id, listed);
					else if (known.metadata.variant !== listed.metadata.variant) {
						throw conflict(`episode ${listed.id}`, "lists the episode as two variants");
					}
				}
			}
			const newest = [...videos.values()]
				.filter(wanted)
				.sort(
					(a, b) =>
						Number(b.info.timestamp ?? Number.NEGATIVE_INFINITY) - Number(a.info.timestamp ?? Number.NEGATIVE_INFINITY),
				);
			if (season !== null && newest.length === 0 && variants?.length === 1) {
				const variant = variants[0]?.replaceAll("_", " ");
				throw new CatalogError(
					`ARD Mediathek lists no ${variant} of season ${season} of ${show.title} [${nativeId}]`,
					"unavailable",
				);
			}
			if (season !== null && videos.size === 0) {
				throw new CatalogError(`ARD Mediathek lists no season ${season} of show ${nativeId}`, "unavailable");
			}
			return { channel, videos: limit ? newest.slice(0, limit) : newest };
		},

		async video(videoId, listed) {
			const nativeId = toNativeId(videoId);
			refuseBroadcaster(nativeId);
			return describe(await client.item(nativeId), listed);
		},

		async download(videoId, queued) {
			const nativeId = toNativeId(videoId);
			refuseBroadcaster(nativeId);
			let found: Player;
			try {
				found = await client.item(nativeId);
			} catch (error) {
				// The page of an episode that left the Mediathek answers 404.
				if (error instanceof CatalogError && error.reason === "unavailable") return expired(videoId);
				throw error;
			}
			const refusal = refusalOfPage(found, now());
			if (refusal) return refusal;
			// Without it nothing proves that yt-dlp downloaded this episode.
			if (found.contentId === null) {
				throw new CatalogError(`ARD Mediathek sent no content ID for episode ${nativeId}`, "incomplete");
			}
			const described = describe(found, queued);
			// What the page leaves out now the queue row still knows; yt-dlp is never asked for it.
			const timestamp = described.info.timestamp ?? queued.info.timestamp;
			const description = described.metadata.description || queued.metadata.description || null;
			return ardDownload(videoId, found, {
				...described,
				info: { ...described.info, ...(timestamp === undefined || timestamp === null ? {} : { timestamp }) },
				metadata: { ...described.metadata, description },
			});
		},

		async availability(videoId) {
			const nativeId = toNativeId(videoId);
			refuseBroadcaster(nativeId);
			let found: Player;
			try {
				found = await client.item(nativeId);
			} catch (error) {
				// The page of an episode that left the Mediathek answers 404 (or 410); nothing else says it is gone.
				if (error instanceof CatalogError && error.reason === "unavailable") return "gone";
				throw error;
			}
			// A page still served may itself say that its offer has ended; the stored end date alone never does. The
			// page is read as strictly as everywhere else: a malformed time fails instead of deciding either way.
			const until = describe(found).metadata.available_until;
			return typeof until === "number" && until * 1000 <= now() ? "gone" : "offered";
		},

		async kindOf(id) {
			const nativeId = toNativeId(id);
			if (isBroadcasterId(nativeId)) return "channel";
			refuseBroadcaster(nativeId);
			try {
				await client.item(nativeId);
				return "video";
			} catch (error) {
				if (!(error instanceof CatalogError) || error.reason !== "unavailable") throw error;
			}
			try {
				await client.grouping(nativeId);
				return "channel";
			} catch (error) {
				if (!(error instanceof CatalogError) || error.reason !== "unavailable") throw error;
				throw new CatalogError(`ARD Mediathek has no show or episode ${nativeId}`, "unavailable");
			}
		},
	};
}
