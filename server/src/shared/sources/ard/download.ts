import { long2short } from "../../lib/iso639.ts";
import { toNativeId } from "../ids.ts";
import type { CatalogDownload, CatalogVideo, DownloadFailure, DownloadRefusal } from "../source.ts";
import type { Variant } from "./catalog.ts";
import type { Player } from "./client.ts";

// An ARD episode as the downloader meets it. yt-dlp (its ARDMediathek extractor) fetches the file from the
// episode's page but names it by ARD's numeric content ID; the episode's base64 ID is its display_id, taken from the
// requested URL. The catalog, not yt-dlp, names and describes the video. The page also says what keeps an episode
// from being downloaded: an age rating ARD shows only at night or to verified accounts, an offer limited to Germany,
// its end date.

// yt-dlp names ARD's formats "<protocol>-<stream kind>[-<n>]": "http-main" alone when an episode has one progressive
// file, "http-main-0" and on, or "hls-main-<bitrate>". The sign language stream ("sign-language") is another kind.
const MAIN_STREAM = "[format_id~='^(?:hls|http)-main(?:-|$)']";
// The language yt-dlp gives a rendition is the audio's language code with ARD's audio kind appended unless the kind
// is standard: "deu", "eng" (an original version), "deu-audio-description", "deu-speech-optimized". One page holds
// every rendition of an episode and all its variants, so the variant is chosen here, by the audio.
const VARIANT_AUDIO: Record<Variant, { filter: string; strict: boolean }> = {
	// Plain audio, the speech-optimized and the described renditions left out; no fallback, a standard episode
	// downloaded with another variant's audio would be filed wrongly.
	standard: { filter: `${MAIN_STREAM}[language!*=?-]`, strict: true },
	audio_description: { filter: `${MAIN_STREAM}[language*=description]`, strict: false },
	original_version: { filter: `${MAIN_STREAM}[language!^=?deu]`, strict: false },
	original_with_subtitles: { filter: `${MAIN_STREAM}[language!^=?deu]`, strict: false },
	sign_language: { filter: "[format_id*=-sign-language]", strict: false },
};
// yt-dlp's default format selection, which a missing setting means.
const DEFAULT_FORMAT = "bv*+ba/b";
// The size limits a format string sets, e.g. a preset's "[width<=1280][height<=720]" and its portrait box's
// "[width<=720][height<=1280]".
const SIZE_LIMIT = /\[(?:height|width)<=?(\d+)\]/g;
// The original language ARD marks: yt-dlp's ARD extractor gives German audio language preference 10, others -10.
const ORIGINAL_LANGUAGE = "[language_preference>0]";
// The age check of yt-dlp's extractor, and yt-dlp's own words for a geo restriction.
const AGE_FAILURE = /only available for age verified users|after 22:00/i;
const GEO_FAILURE = /not available from your location|not available due to geoblocking/i;
// The fields yt-dlp fills from ARD's media metadata, which its page and the queue row describe instead.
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

function isoMinutes(epochMs: number): string {
	return `${new Date(epochMs).toISOString().slice(0, 16).replace("T", " ")} UTC`;
}

/**
 * The box a format string limits video to: its short side, the smallest of its size limits, and its long side, the
 * largest where it sets two different ones (a preset's 1280 × 720), else null. Null for no limit at all.
 */
type SizeBox = Readonly<{ short: number; long: number | null }>;
function sizeBox(format: string): SizeBox | null {
	const limits = [...format.matchAll(SIZE_LIMIT)].map((match) => Number(match[1]));
	if (!limits.length) return null;
	const short = Math.min(...limits);
	const long = Math.max(...limits);
	return { short, long: long > short ? long : null };
}

/** The box as yt-dlp filters, landscape and portrait, the way the frontend's presets write it for video. */
function boxFilters(box: SizeBox): string[] {
	const long = (side: "width" | "height") => (box.long === null ? "" : `[${side}<=${box.long}]`);
	return [
		`[aspect_ratio>=1]${long("width")}[height<=${box.short}]`,
		`[aspect_ratio<1][width<=${box.short}]${long("height")}`,
	];
}

/**
 * The configured format with its box applied to every alternative within it. ARD offers only streams with video and
 * audio together, so a preset's "best video within 1280 × 720 + best audio" never matches there and falls through
 * to its unlimited "best".
 */
function within(base: string, box: SizeBox | null, filter: string): string[] {
	if (box === null) return [`(${base})${filter}`];
	return boxFilters(box).map((size) => `(${base})${size}${filter}`);
}

/** A refusal for an episode the service no longer has. */
export function expired(videoId: string): DownloadRefusal {
	return {
		refused: "expired",
		message: `ARD Mediathek no longer offers the episode ${toNativeId(videoId)}: it has left the Mediathek.`,
	};
}

/** What the episode's page says keeps it from being downloaded now, or null. */
export function refusalOfPage(found: Player, now: number): DownloadRefusal | null {
	const until = found.availableTo ? Date.parse(found.availableTo) : Number.NaN;
	if (Number.isFinite(until) && until <= now) {
		return {
			refused: "expired",
			message: `ARD Mediathek offered this episode until ${isoMinutes(until)}: it has left the Mediathek.`,
		};
	}
	const rating =
		found.maturityContentRating && found.maturityContentRating !== "NONE"
			? `, rated ${found.maturityContentRating},`
			: "";
	if (found.blockedByFsk) {
		return {
			refused: "age_restricted",
			message: `ARD Mediathek shows this episode${rating} only to age-verified accounts or between 22:00 and 06:00 German time.`,
		};
	}
	if (found.blockedByLoginOnly) {
		const window = [
			found.loginOnlyAfter ? `after ${found.loginOnlyAfter}` : null,
			found.loginOnlyUntil ? `until ${found.loginOnlyUntil}` : null,
		].filter(Boolean);
		return {
			refused: "age_restricted",
			message: `ARD Mediathek shows this episode${rating} only to signed-in, age-verified accounts${window.length ? ` (${window.join(", ")})` : ""}.`,
		};
	}
	return null;
}

/** Subtitle languages as the archive names them: ARD's three-letter codes in the two letters YouTube uses. */
function shortLanguages(tracks: unknown): unknown {
	if (typeof tracks !== "object" || tracks === null || Array.isArray(tracks)) return tracks;
	const renamed: Record<string, unknown> = {};
	for (const [lang, formats] of Object.entries(tracks)) {
		const short = long2short(lang) ?? lang;
		// A track under both codes keeps the one already named in two letters.
		if (!Object.hasOwn(renamed, short) || short === lang) renamed[short] = formats;
	}
	return renamed;
}

/** The download of an episode whose page (found) the catalog described as video. */
export function ardDownload(videoId: string, found: Player, video: CatalogVideo): CatalogDownload {
	const nativeId = toNativeId(videoId);
	const germanyOnly = found.geoblocked === true || found.mediaCollection?.embedded?.isGeoBlocked === true;
	const variant = (video.metadata.variant ?? "standard") as Variant;
	const audio = VARIANT_AUDIO[variant] ?? VARIANT_AUDIO.standard;
	return {
		video,
		format(format, sort) {
			const base = format?.trim() || DEFAULT_FORMAT;
			const box = sizeBox(base);
			const standard = variant === "standard";
			const filters = audio.strict ? [audio.filter] : [audio.filter, ""];
			// Within the box first, a standard episode in the original language ARD marks before any other at any size
			// there. Nothing within the box: the smallest stream above it, which the "res:<short side>" sort puts first,
			// rather than no download; the language only decides between streams of one size there.
			const chosen = [
				...(standard && box !== null ? within(base, box, `${audio.filter}${ORIGINAL_LANGUAGE}`) : []),
				...filters.flatMap((filter) => within(base, box, filter)),
				...(box === null ? [] : filters.map((filter) => `b${filter}`)),
			];
			// The box's short side comes before any configured sort, which could otherwise prefer a larger or smaller
			// stream within the "best" alternative; without a box the configured sort decides as for YouTube, and a
			// standard episode prefers the original language at any size. The progressive MP4 over HLS at the same
			// resolution: one request, no fragments to merge.
			const sorted =
				box === null
					? [...(standard ? ["lang"] : []), ...(sort ?? []), "res"]
					: [`res:${box.short}`, ...(standard ? ["lang"] : []), ...(sort ?? [])];
			return { format: chosen.join("/"), sort: [...sorted, "proto"] };
		},
		archiveInfo(info) {
			// display_id only repeats the requested URL; the content ID is what yt-dlp read from the page it got.
			if (info.display_id !== nativeId || found.contentId === null || info.id !== String(found.contentId)) {
				throw new RangeError(
					`[download][${videoId}] yt-dlp downloaded the ARD episode ${String(info.id)} (${String(info.display_id)}), not ${String(found.contentId)} (${nativeId})`,
				);
			}
			const language = typeof info.language === "string" ? (long2short(info.language) ?? info.language) : null;
			const meta: Record<string, unknown> = { ...info };
			for (const field of PUBLICATION_FIELDS) delete meta[field];
			Object.assign(meta, video.info, {
				id: videoId,
				uploader: video.channel.channel_name,
				thumbnail: video.info.thumbnail ?? info.thumbnail ?? null,
				subtitles: shortLanguages(info.subtitles),
				automatic_captions: shortLanguages(info.automatic_captions),
				language,
				tags: [],
				categories: [],
			});
			delete meta.uploader_id;
			const description = video.metadata.description;
			if (typeof description === "string" && description) meta.description = description;
			return meta;
		},
		refusalOf(failure: DownloadFailure) {
			if (AGE_FAILURE.test(failure.message)) {
				return {
					refused: "age_restricted",
					message:
						"ARD Mediathek shows this episode only to age-verified accounts or between 22:00 and 06:00 German time.",
				};
			}
			// Only the stream requests of an episode offered only in Germany, none of them answered and every one
			// refused, show it geo-blocked: a 403 of ARD's API, a stream failing otherwise, one stream reached, or a 403
			// for an episode offered everywhere is an ordinary failure, retried.
			const streamsRefused =
				failure.streams.length > 0 && failure.streams.every((stream) => !stream.ok && stream.status === 403);
			if (GEO_FAILURE.test(failure.message) || (germanyOnly && streamsRefused)) {
				return {
					refused: "geo_blocked",
					message: "ARD Mediathek offers this episode only in Germany and refused the download from here.",
				};
			}
			return null;
		},
	};
}
