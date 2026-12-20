import { long2short } from "../../lib/iso639.ts";
import { boxFilters, DEFAULT_FORMAT, sizeBox } from "../formats.ts";
import { toNativeId } from "../ids.ts";
import type { CatalogDownload, CatalogVideo, DownloadFailure, DownloadRefusal } from "../source.ts";
import type { Playable } from "./client.ts";

// A ZDF episode as the downloader meets it. yt-dlp (its zdf extractor) names the episode by the slug of the URL it
// was given, never by what ZDF answered, so the slug proves only that the right page was asked for. What proves the
// file is this episode is ZDF's content ID: yt-dlp reports the basename of the media it downloaded as its old
// archive ID ("zdf <basename>"), and ZDF's API names the same basename in the episode's media template. The catalog,
// not yt-dlp, names and describes the video.
//
// One episode holds every rendition: normal sound, audio description and German Sign Language, each in MP4, WebM
// and HLS. The standard picture is downloaded with the normal sound, or with the described sound where the show's
// audio description switch asks for it and the episode has it; never the sign-language rendition.

// yt-dlp appends "dgs" to the format ID of every rendition with German Sign Language ("hls-5411-dgs-0"). WebM files
// cannot be written into the archive's MP4, which yt-dlp only remuxes when it merges two streams; an episode offered
// only in WebM is not downloaded.
const PICTURE = "[format_id!*=dgs][ext!=webm]";
// yt-dlp's zdf extractor gives audio description language preference -10 and normal German sound 10 or 5, another
// language 1, and marks the described sound in format_note: ZDF's class "ad" on its combined streams (and on the
// video of its HLS rendition), "Audiodeskription" on its HLS audio.
const STANDARD = `${PICTURE}[language_preference>0]`;
const DESCRIBED_NOTE = "'^(?:ad|Audiodeskription)(?:$|,)'";
const DESCRIBED = `${PICTURE}[format_note~=${DESCRIBED_NOTE}]`;
// Normal sound yt-dlp prefers no language of: a language it does not know, or another sound class. Only the
// described sound is left out by its markers, so the episode is not refused for an unmarked language.
const UNMARKED = `${PICTURE}[format_note!~=?${DESCRIBED_NOTE}]`;
// Presets have separate video and audio selectors followed by a combined stream. Only the picture
// has dimensions, and the same HLS picture can serve either soundtrack.
function rendition(base: string, size: string, sound: string): string {
	if (!size && sound !== DESCRIBED) return `(${base})${sound}`;
	const preset =
		/^(\([^+]+\)|(?:bv|bestvideo)\*?(?:\[[^\]]+\])*)\+(\([^+]+\)|(?:ba|bestaudio)(?:\[[^\]]+\])*)\/(?:b|best)$/.exec(
			base,
		);
	if (!preset) {
		const combined = `(${base})${size}${sound}`;
		return sound === DESCRIBED ? `bv${size}${PICTURE}+ba${sound}/${combined}` : combined;
	}
	const video = preset[1] === "bv*" ? "bv" : preset[1];
	const audio = preset[2];
	const picture = sound === DESCRIBED ? PICTURE : sound;
	return `${video}${size}${picture}+${audio}${sound}/b${size}${sound}`;
}

// No positive dimension equals zero. yt-dlp's optional comparison also accepts a missing field.
const UNKNOWN_SIZE = ["[width=?0]", "[height=?0]"];

/** The channel override that asks a show's downloads for the described sound. */
export const AUDIO_DESCRIPTION_OVERRIDE = "download_audio_description";
// yt-dlp's words for a geo restriction.
const GEO_FAILURE = /not available from your location|not available due to geoblocking/i;
// A rejected selector also makes no requests, but says nothing about what ZDF offered.
const NO_STREAM = /No video formats found/i;
// The German youth-protection hours: what is rated FSK 16 is shown from 22:00, FSK 18 from 23:00, until 06:00 German
// time. That ZDF withholds the streams outside them is an assumption the refusal rests on.
const NIGHT_FROM: Record<string, number> = { "16": 22, "18": 23 };
const NIGHT_UNTIL = 6;
const FSK = /^FSK\s*(\d+)$/i;
const GERMAN_HOUR = new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/Berlin", hour: "numeric", hourCycle: "h23" });
// The fields yt-dlp fills from ZDF's answer, which the catalog and the queue row describe instead.
const PUBLICATION_FIELDS = [
	"timestamp",
	"upload_date",
	"release_timestamp",
	"release_date",
	"release_year",
	"modified_timestamp",
	"modified_date",
	"description",
] as const;
// The episode's media template names its content ID, as yt-dlp reads it from a media URL.
const CONTENT_ID = /\/vod\/ptmd\/[^/?#]+\/(\w+)/;

/** Whether an episode rated fsk (ZDF's "FSK 16") is outside its viewing hours at now (epoch milliseconds). */
export function outsideViewingHours(fsk: string | null | undefined, now: number): boolean {
	const from = NIGHT_FROM[FSK.exec(fsk?.trim() ?? "")?.[1] ?? ""];
	if (from === undefined) return false;
	const hour = Number(GERMAN_HOUR.format(now));
	return hour < from && hour >= NIGHT_UNTIL;
}

function isoMinutes(epochMs: number): string {
	return `${new Date(epochMs).toISOString().slice(0, 16).replace("T", " ")} UTC`;
}

/** A refusal for an episode the service no longer has. */
export function expired(videoId: string): DownloadRefusal {
	return {
		refused: "expired",
		message: `ZDF Mediathek no longer offers the episode ${toNativeId(videoId)}: it has left the Mediathek.`,
	};
}

/** A refusal for an episode whose offer ended by the clock (epoch milliseconds), or null while it lasts. */
export function expiredBy(until: number | null, now: number): DownloadRefusal | null {
	if (until === null || until * 1000 > now) return null;
	return {
		refused: "expired",
		message: `ZDF Mediathek offered this episode until ${isoMinutes(until * 1000)}: it has left the Mediathek.`,
	};
}

/**
 * ZDF's content ID of the media yt-dlp downloads: that of the first rendition without sign language, the one whose
 * media yt-dlp names the download by. Null when the answer names none.
 */
export function contentIdOf(found: Playable): string | null {
	const node = found.currentMedia.nodes.find((media) => media.ptmdTemplate && media.vodMediaType !== "DGS");
	return (node?.ptmdTemplate && CONTENT_ID.exec(node.ptmdTemplate)?.[1]) || null;
}

/**
 * Subtitle languages as the archive names them: ZDF's three-letter codes in the two letters YouTube uses. yt-dlp
 * lists the captions of every rendition under one language, the sign-language rendition's first; a language keeps
 * those of the downloaded media (its content ID in their path) where it has any, and never those of another
 * rendition of it (the content ID with a suffix, "<id>_dgs").
 */
function shortLanguages(tracks: unknown, contentId: string): unknown {
	if (typeof tracks !== "object" || tracks === null || Array.isArray(tracks)) return tracks;
	const renamed: Record<string, unknown> = {};
	for (const [lang, formats] of Object.entries(tracks)) {
		const short = long2short(lang) ?? lang;
		const url = (track: { url?: unknown } | null) => (typeof track?.url === "string" ? track.url : "");
		const own = Array.isArray(formats) ? formats.filter((track) => url(track).includes(`/${contentId}/`)) : [];
		const other = new RegExp(`/${contentId}_\\w+/`);
		const kept = !Array.isArray(formats)
			? formats
			: own.length
				? own
				: formats.filter((track) => !other.test(url(track)));
		// A language with only another rendition's tracks has none for this file.
		if (Array.isArray(kept) && kept.length === 0) continue;
		// A track under both codes keeps the one already named in two letters.
		if (!Object.hasOwn(renamed, short) || short === lang) renamed[short] = kept;
	}
	return renamed;
}

/** Whether yt-dlp downloaded the described sound: a format it took that carries sound marked as described. */
function describedIn(info: Record<string, unknown>): boolean {
	const taken = Array.isArray(info.requested_formats) ? (info.requested_formats as Record<string, unknown>[]) : [info];
	const note = new RegExp(DESCRIBED_NOTE.slice(1, -1));
	return taken.some(
		(format) => format.acodec !== "none" && typeof format.format_note === "string" && note.test(format.format_note),
	);
}

/**
 * The download of an episode whose answer (found) the catalog described as video, with its content ID; now is the
 * clock (epoch milliseconds) its refusals are read by.
 */
export function zdfDownload(
	videoId: string,
	found: Playable,
	video: CatalogVideo,
	contentId: string,
	now: () => number = Date.now,
): CatalogDownload {
	const nativeId = toNativeId(videoId);
	const standard = found.currentMedia.nodes.find((media) => media.vodMediaType !== "DGS");
	const regional = (standard?.geoLocation ?? "NONE").toUpperCase() !== "NONE";
	const fsk = found.streamingOptions?.fsk?.trim() ?? null;
	// Only the download knows which sound it took, so archiveInfo settles the variant.
	const metadata = { ...video.metadata };
	return {
		video: { ...video, metadata },
		format(format, sort, overrides = {}) {
			const base = format?.trim() || DEFAULT_FORMAT;
			const box = sizeBox(base);
			// The described sound first where the switch asks for it, then the normal sound yt-dlp prefers, then normal
			// sound it has no preference for. The box holds the video only (with HLS the sound comes separately), and
			// every stream within it comes before any above it: then the smallest above it, which the
			// "res:<short side>" sort puts first, rather than no download; never the sign-language rendition.
			const sounds = [...(overrides[AUDIO_DESCRIPTION_OVERRIDE] === true ? [DESCRIBED] : []), STANDARD, UNMARKED];
			const choices = (selector: string, sizes: string[]) =>
				sounds.flatMap((sound) => sizes.map((size) => rendition(selector, size, sound)));
			const chosen =
				box === null
					? choices(base, [""])
					: [
							...choices(base, boxFilters(box)),
							...choices(DEFAULT_FORMAT, UNKNOWN_SIZE),
							...choices(DEFAULT_FORMAT, [""]),
						];
			// The box's short side comes before any configured sort, which could otherwise prefer a larger or smaller
			// stream within it; without a box the configured sort decides as for YouTube. ZDF's main sound before its
			// other normal sound, and the progressive MP4 over HLS at the same resolution: one request, no fragments.
			const sorted = box === null ? ["lang", ...(sort ?? []), "res"] : [`res:${box.short}`, "lang", ...(sort ?? [])];
			return { format: chosen.join("/"), sort: [...sorted, "proto"] };
		},
		archiveInfo(info) {
			const archived = Array.isArray(info._old_archive_ids) ? info._old_archive_ids : [];
			const displayId = info.display_id ?? info.id;
			// The show yt-dlp read from the same answer, where both name one.
			const show = found.smartCollection?.canonical;
			const otherShow = typeof info.series_id === "string" && show != null && info.series_id !== show;
			if (info.id !== nativeId || displayId !== nativeId || !archived.includes(`zdf ${contentId}`) || otherShow) {
				throw new RangeError(
					`[download][${videoId}] yt-dlp downloaded the ZDF episode ${String(info.id)} (${archived.map(String).join(", ") || "no content ID"}), not ${nativeId} (zdf ${contentId})`,
				);
			}
			const language = typeof info.language === "string" ? (long2short(info.language) ?? info.language) : null;
			const meta: Record<string, unknown> = { ...info };
			for (const field of PUBLICATION_FIELDS) delete meta[field];
			Object.assign(meta, video.info, {
				id: videoId,
				uploader: video.channel.channel_name,
				thumbnail: video.info.thumbnail ?? info.thumbnail ?? null,
				subtitles: shortLanguages(info.subtitles, contentId),
				automatic_captions: shortLanguages(info.automatic_captions, contentId),
				language,
				tags: [],
				categories: [],
			});
			delete meta.uploader_id;
			const description = video.metadata.description;
			if (typeof description === "string" && description) meta.description = description;
			// One episode with either sound: the same ID and file, its variant saying which sound it has.
			metadata.variant = describedIn(info) ? "audio_description" : "standard";
			return meta;
		},
		refusalOf(failure: DownloadFailure) {
			const reached = failure.streams.some((stream) => stream.ok);
			// Only the stream requests of an episode ZDF offers in a region, none of them answered and every one
			// refused, show it geo-blocked: a 403 of ZDF's API, a stream failing otherwise, one stream reached, or a 403
			// for an episode offered everywhere is an ordinary failure, retried.
			const streamsRefused =
				failure.streams.length > 0 && failure.streams.every((stream) => !stream.ok && stream.status === 403);
			if (GEO_FAILURE.test(failure.message) || (regional && streamsRefused)) {
				return {
					refused: "geo_blocked",
					message: "ZDF Mediathek offers this episode only in some countries and refused the download from here.",
				};
			}
			// An episode rated for the night only, outside its hours, that offered no stream or had every stream
			// request refused; the daily retry may meet it at night. Within its hours, or with a stream failing
			// otherwise, it is an ordinary failure.
			const offeredNone = failure.streams.length === 0 && NO_STREAM.test(failure.message);
			if (outsideViewingHours(fsk, now()) && !reached && (offeredNone || streamsRefused)) {
				return {
					refused: "age_restricted",
					message: `ZDF Mediathek shows this episode, rated ${fsk}, only at night (German time).`,
				};
			}
			return null;
		},
	};
}
