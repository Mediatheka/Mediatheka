import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
	type ChannelIndexDeps,
	indexChannel,
	indexDescribedChannel,
} from "../../../features/channels/index-channel.ts";
import { createDownloader, type DownloaderDeps } from "../../../features/downloads/downloader.ts";
import { createPendingList } from "../../../features/downloads/pending.ts";
import { claimRunVideos } from "../../../features/downloads/runs.ts";
import { videoThumbs } from "../../../features/downloads/thumbnails.ts";
import { rescanFilesystem } from "../../../features/maintenance/rescan.ts";
import { ffmpeg, maintenanceDeps, mediaSamples, type Samples } from "../../../features/maintenance/testing.ts";
import { createSponsorBlockLookup } from "../../../features/videos/index.ts";
import type { Database } from "../../db/client.ts";
import { createMigratedPgliteDatabase } from "../../db/pglite.ts";
import type { JobContext } from "../../jobs/index.ts";
import { readArchiveTags } from "../../media-tools/archive-tags.ts";
import { mediaTools } from "../../media-tools/testing.ts";
import { createStorage, type Storage } from "../../storage/index.ts";
import { failure, type YtDlpFailure } from "../../ytdlp/errors.ts";
import { DOWNLOAD_SETTINGS_DEFAULTS } from "../../ytdlp/index.ts";
import { ytDlpPython } from "../../ytdlp/testing/harness.ts";
import {
	type CatalogDownload,
	CatalogError,
	type CatalogVideo,
	type DownloadRefusal,
	parseLinks,
	sourceOfId,
	zdf,
} from "../index.ts";
import { createZdfCatalog } from "./catalog.ts";
import { createZdfClient, type Fetch, GRAPHQL, TOKEN_URL } from "./client.ts";

// Downloading ZDF episodes against answers recorded on 2026-12-20 (fixtures/download-answers.json): what the
// Download query answers for a logo! episode (sign language and standard renditions, offered everywhere until
// 2027-12-18) and a heute-show episode (also with audio description), and what yt-dlp 2026.08.19 described for both
// (yt-dlp -J, trimmed to the fields read and the formats' fields its selector uses). The episodes and the show come
// from fixtures/check-answers.json, the token and unknown names from fixtures/answers.json. Restricted episodes are
// the recorded ones edited, as no recorded episode is one; yt-dlp's failures are its own messages. Nothing here
// calls the network.

const LOGO = "logo-vom-freitag-18-dezember-2026-102";
const HEUTE = "heute-show-vom-18-dezember-2026-100";
const UNKNOWN = "no-such-episode-100";
const VIDEO = `zdf.${LOGO}`;
const SHOW = "zdf.logo-154";
const TITLE = "logo! vom Freitag, 18. Dezember 2026";
const PAGE = `https://www.zdf.de/video/${LOGO}`;
const CONTENT_ID = "261218_1925_sendung_log";
const BROADCAST = Date.parse("2026-12-18T18:25:00Z") / 1000;
const UNTIL = Date.parse("2027-12-18T18:25:00Z") / 1000;
// When the answers were recorded: the recorded token is valid then, whatever the wall clock says.
const RECORDED_AT = Date.parse("2026-12-20T03:00:05Z");
// The catalog's clock in every test: after the recording, before the logo! episode's offer ends; 01:00 German time.
const NOW = Date.UTC(2027, 0, 1);
// The same day at 13:00 German time, outside the hours of an episode rated FSK 16 or 18.
const DAY = Date.UTC(2027, 0, 1, 12);

const GEO_FAILURE =
	"ERROR: [ZDF] logo-vom-freitag-18-dezember-2026-102: This video is not available from your location due to geo restriction";
const EMPTY = "ERROR: [ZDF] x: No video formats found!";
// Both a selector rejection and failed stream checks can produce this message.
const NO_FORMAT =
	"ERROR: [ZDF] logo-vom-freitag-18-dezember-2026-102: Requested format is not available. Use --list-formats for a list of available formats";
// A refused request of ZDF's API, before any stream was asked for.
const API_FORBIDDEN =
	"ERROR: [ZDF] logo-vom-freitag-18-dezember-2026-102: Unable to download JSON metadata: HTTP Error 403: Forbidden";

type Answer = { status: number; body: unknown };
const fixture = (name: string) => JSON.parse(readFileSync(join(import.meta.dirname, "fixtures", name), "utf8"));
const recordedDownloads = fixture("download-answers.json") as {
	api: Record<string, Answer>;
	ytdlp: Record<string, Record<string, unknown>>;
};
const answers: Record<string, Answer> = {
	...(fixture("answers.json") as Record<string, Answer>),
	...(fixture("check-answers.json") as Record<string, Answer>),
	...recordedDownloads.api,
};
const DESCRIBED = recordedDownloads.ytdlp[LOGO] as Record<string, unknown>;
const HEUTE_DESCRIBED = recordedDownloads.ytdlp[HEUTE] as Record<string, unknown>;

beforeEach(() => {
	vi.useFakeTimers({ toFake: ["Date"], now: RECORDED_AT });
});
afterEach(() => {
	vi.useRealTimers();
	vi.unstubAllGlobals();
});

/** The recording key of a request: the token, or a query's operation and variables. */
function keyOf(url: string): string {
	if (url === TOKEN_URL) return "token";
	const params = new URL(url).searchParams;
	return `${params.get("operationName")} ${params.get("variables")}`;
}
const downloadKey = (canonical: string) => `Download ${JSON.stringify({ canonical })}`;

type Body = Record<string, unknown>;
type Media = { vodMediaType: string; ptmdTemplate: string; geoLocation: string };
/** The recorded Download answer of an episode, changed as ZDF would send it for a restricted one. */
function playableBody(canonical: string, change: (episode: Body & { currentMedia: { nodes: Media[] } }) => void): Body {
	const body = structuredClone(answers[downloadKey(canonical)]?.body) as { data: { videoByCanonical: never } };
	change(body.data.videoByCanonical);
	return body;
}
type Routes = Record<string, () => Response>;
const editedDownload = (canonical: string, change: Parameters<typeof playableBody>[1]): Routes => {
	const body = playableBody(canonical, change);
	return { [downloadKey(canonical)]: () => Response.json(body) };
};

/** The recorded API: every request is logged; one without a recording fails, artwork answers with an image. */
function recorded(overrides: Routes = {}, image?: Uint8Array): Fetch & { calls: string[] } {
	const calls: string[] = [];
	const fetch = async (url: string) => {
		calls.push(url);
		if (image && url !== TOKEN_URL && !url.startsWith(GRAPHQL)) return new Response(image);
		const key = keyOf(url);
		const override = overrides[key];
		if (override) return override();
		const answer = answers[key];
		if (!answer) throw new Error(`no recorded ZDF answer for ${key}`);
		return new Response(JSON.stringify(answer.body), { status: answer.status });
	};
	return Object.assign(fetch, { calls });
}

function catalog(overrides: Routes = {}, clock = NOW) {
	return createZdfCatalog(createZdfClient({ fetch: recorded(overrides), now: () => RECORDED_AT }), () => clock);
}

/** The queue row's view of an episode, as the queue took it from the recorded answer. */
async function queuedOf(canonical: string): Promise<CatalogVideo> {
	return catalog().video(`zdf.${canonical}`);
}

async function answerOf(overrides: Routes, canonical: string, queued?: CatalogVideo, clock = NOW) {
	return catalog(overrides, clock).download?.(`zdf.${canonical}`, queued ?? (await queuedOf(canonical)));
}

async function prepared(
	overrides: Routes = {},
	canonical = LOGO,
	queued?: CatalogVideo,
	clock = NOW,
): Promise<CatalogDownload> {
	const answer = await answerOf(overrides, canonical, queued, clock);
	if (!answer || "refused" in answer) throw new Error(`no download: ${JSON.stringify(answer)}`);
	return answer;
}

async function refusal(overrides: Routes, canonical = LOGO, clock = NOW): Promise<DownloadRefusal> {
	const queued = await queuedOf(LOGO);
	const answer = await answerOf(overrides, canonical, canonical === UNKNOWN ? queued : undefined, clock);
	if (!answer || !("refused" in answer)) throw new Error("the catalog did not refuse");
	return answer;
}

type Request = number | null | "ok" | "manifest 403";
/** A failed download as the downloader hands it to the catalog: its stream requests by status, "ok" for answered. */
const failed = (message: string, requests: Request[] = []) => ({
	message,
	streams: requests.map((request, index) =>
		request === "manifest 403"
			? { kind: "manifest" as const, formatId: null, ok: false, status: 403 }
			: {
					kind: "stream" as const,
					formatId: `http-h264_aac_mp4_http_na_na-${index}`,
					ok: request === "ok",
					status: request === "ok" ? null : request,
				},
	),
});

// The frontend's quality presets (frontend/src/new/lib/downloadFormat.ts compileFormat), H.264 with any audio.
const H264_1080 =
	"(bv[vcodec^=avc1][aspect_ratio>=1][width<=1920][height<=1080]/bv[vcodec^=avc1][aspect_ratio<1][width<=1080][height<=1920]/bv[aspect_ratio>=1][width<=1920][height<=1080]/bv[aspect_ratio<1][width<=1080][height<=1920]/wv)+(ba[acodec^=mp4a]/ba)/b";
const H264_720 =
	"(bv[vcodec^=avc1][aspect_ratio>=1][width<=1280][height<=720]/bv[vcodec^=avc1][aspect_ratio<1][width<=720][height<=1280]/bv[aspect_ratio>=1][width<=1280][height<=720]/bv[aspect_ratio<1][width<=720][height<=1280]/wv)+(ba[acodec^=mp4a]/ba)/b";
const PICTURE = "[format_id!*=dgs][ext!=webm]";
const STANDARD = `${PICTURE}[language_preference>0]`;
const UNMARKED = `${PICTURE}[format_note!~=?'^(?:ad|Audiodeskription)(?:$|,)']`;
const DESCRIBED_SOUND = `${PICTURE}[format_note~='^(?:ad|Audiodeskription)(?:$|,)']`;
const AUDIO_DESCRIPTION = { download_audio_description: true };
const LANDSCAPE = "[aspect_ratio>=1][width<=1280][height<=720]";
const PORTRAIT = "[aspect_ratio<1][width<=720][height<=1280]";
const VIDEO_720 = H264_720.split("+")[0];
const AUDIO = "(ba[acodec^=mp4a]/ba)";
const FALLBACK = `(bv*+ba/b)${STANDARD}/(bv*+ba/b)${UNMARKED}`;

describe("a ZDF episode for the downloader", () => {
	it("is described by ZDF's answer, and yt-dlp's answer is checked and renamed to the stored episode", async () => {
		const download = await prepared();
		expect(download.video).toMatchObject({
			id: VIDEO,
			info: { title: TITLE, channel_id: SHOW, channel: "logo!", timestamp: BROADCAST },
			metadata: { variant: "standard", season: 2026, episode: 347, available_until: UNTIL },
		});
		const meta = download.archiveInfo(structuredClone({ ...DESCRIBED, timestamp: 1, upload_date: "19700101" }));
		expect(meta).toMatchObject({
			id: VIDEO,
			title: TITLE,
			channel_id: SHOW,
			channel: "logo!",
			uploader: "logo!",
			// ZDF's broadcast time, never yt-dlp's.
			timestamp: BROADCAST,
			description: expect.stringContaining("Gefährliche Böller"),
			language: "de",
			tags: [],
			categories: [],
		});
		expect(meta).not.toHaveProperty("upload_date");
		expect(meta.chapters).toHaveLength(6);
		expect(Object.keys(meta.subtitles as object)).toEqual(["de"]);
	});

	it("keeps the subtitles of the standard rendition, which yt-dlp lists after the sign-language ones", async () => {
		const download = await prepared({}, HEUTE);
		const meta = download.archiveInfo(structuredClone(HEUTE_DESCRIBED));
		const urls = (meta.subtitles as Record<string, { url: string; ext: string }[]>).de?.map((track) => track.url);
		expect(urls).toEqual([
			"https://utstreaming.zdf.de/mtt/zdf/26/12/261218_2230_sendung_hsh/5/heute_show_18122026.xml",
			"https://utstreaming.zdf.de/mtt/zdf/26/12/261218_2230_sendung_hsh/5/heute_show_18122026.vtt",
		]);
	});

	it("keeps no subtitles of another rendition when only the sign-language rendition has some", async () => {
		const download = await prepared({}, HEUTE);
		const tracks = (HEUTE_DESCRIBED.subtitles as { deu: { url: string }[] }).deu;
		const signOnly = { ...HEUTE_DESCRIBED, subtitles: { deu: tracks.filter((track) => track.url.includes("_dgs/")) } };
		expect(signOnly.subtitles.deu).toHaveLength(2);
		expect(download.archiveInfo(structuredClone(signOnly)).subtitles).toEqual({});
		// A track of no known rendition stays.
		const unnamed = { url: "https://utstreaming.zdf.de/mtt/zdf/26/12/other/1/heute_show_18122026.vtt", ext: "vtt" };
		const unknown = { ...HEUTE_DESCRIBED, subtitles: { deu: [...signOnly.subtitles.deu, unnamed] } };
		expect(download.archiveInfo(structuredClone(unknown)).subtitles).toEqual({ de: [unnamed] });
	});

	it("refuses yt-dlp's answer for another episode, which it would still name by the requested URL", async () => {
		const download = await prepared();
		const rejected = `yt-dlp downloaded the ZDF episode ${LOGO} (zdf 261218_2230_sendung_hsh), not ${LOGO} (zdf ${CONTENT_ID})`;
		// yt-dlp takes the ID from the URL it was given; the content ID is that of the media it then received.
		expect(() => download.archiveInfo({ ...DESCRIBED, _old_archive_ids: ["zdf 261218_2230_sendung_hsh"] })).toThrow(
			rejected,
		);
		expect(() => download.archiveInfo({ ...DESCRIBED, _old_archive_ids: undefined })).toThrow("(no content ID)");
		expect(() => download.archiveInfo({ ...DESCRIBED, id: HEUTE, display_id: HEUTE })).toThrow(RangeError);
		expect(() => download.archiveInfo({ ...DESCRIBED, display_id: HEUTE })).toThrow(RangeError);
		// The show yt-dlp read from the same answer is another one.
		expect(() => download.archiveInfo({ ...DESCRIBED, series_id: "heute-show-104" })).toThrow(RangeError);
		expect(() => download.archiveInfo(structuredClone(DESCRIBED))).not.toThrow();
	});

	it("fails the download of an episode whose answer names no content ID instead of skipping the check", async () => {
		const routes = editedDownload(LOGO, (episode) => {
			for (const media of episode.currentMedia.nodes) media.ptmdTemplate = null as never;
		});
		const answer = answerOf(routes, LOGO, await queuedOf(LOGO));
		await expect(answer).rejects.toBeInstanceOf(CatalogError);
		await expect(answer).rejects.toThrow(`ZDF Mediathek sent no content ID for episode ${LOGO}`);
	});

	it("takes the broadcast time and description an answer leaves out from the queue row, never from yt-dlp", async () => {
		const queued = await queuedOf(LOGO);
		const routes = editedDownload(LOGO, (episode) => {
			episode.editorialDate = null;
			episode.leadParagraph = null;
			episode.teaser = { ...(episode.teaser as Body), description: null };
			delete episode.availability;
			episode.episodeInfo = null;
		});
		const download = await prepared(routes, LOGO, queued);
		expect(download.video.info.timestamp).toBe(BROADCAST);
		expect(download.video.metadata).toMatchObject({
			description: queued.metadata.description,
			available_until: UNTIL,
			season: 2026,
			episode: 347,
		});
		const meta = download.archiveInfo(structuredClone(DESCRIBED));
		expect([meta.timestamp, meta.description]).toEqual([BROADCAST, queued.metadata.description]);
	});

	it("keeps a preset's box and short side before any configured sort, and only the standard rendition", async () => {
		const download = await prepared();
		expect(download.format(null, null)).toEqual({
			format: `(bv*+ba/b)${STANDARD}/(bv*+ba/b)${UNMARKED}`,
			sort: ["lang", "res", "proto"],
		});
		// Without a preset the configured sort decides the size, as for YouTube.
		expect(download.format(null, ["res:360"])).toEqual({
			format: `(bv*+ba/b)${STANDARD}/(bv*+ba/b)${UNMARKED}`,
			sort: ["lang", "res:360", "res", "proto"],
		});
		const chosen = download.format(H264_720, ["res"]);
		expect(chosen.sort).toEqual(["res:720", "lang", "res", "proto"]);
		expect(
			chosen.format.startsWith(
				`${VIDEO_720}${LANDSCAPE}${STANDARD}+${AUDIO}${STANDARD}/b${LANDSCAPE}${STANDARD}/` +
					`${VIDEO_720}${PORTRAIT}${STANDARD}+${AUDIO}${STANDARD}/b${PORTRAIT}${STANDARD}/`,
			),
		).toBe(true);
		expect(chosen.format).toContain(`b${PORTRAIT}${UNMARKED}/bv[width=?0]${STANDARD}`);
		expect(chosen.format.endsWith(FALLBACK)).toBe(true);
		expect(chosen.format).not.toContain(DESCRIBED_SOUND);
		// Another source's overrides, or the switch off, change nothing.
		expect(download.format(H264_720, ["res"], { download_audio_description: false, index_playlists: true })).toEqual(
			download.format(H264_720, ["res"]),
		);
	});

	it("asks for the described sound first with the audio description switch on, the normal sound after it", async () => {
		for (const canonical of [HEUTE, LOGO]) {
			const download = await prepared({}, canonical);
			expect(download.format(null, null, AUDIO_DESCRIPTION)).toEqual({
				format: `bv${PICTURE}+ba${DESCRIBED_SOUND}/b${DESCRIBED_SOUND}/${FALLBACK}`,
				sort: ["lang", "res", "proto"],
			});
			const preset = download.format(H264_720, null, AUDIO_DESCRIPTION).format;
			expect(
				preset.startsWith(
					`${VIDEO_720}${LANDSCAPE}${PICTURE}+${AUDIO}${DESCRIBED_SOUND}/b${LANDSCAPE}${DESCRIBED_SOUND}/`,
				),
			).toBe(true);
			expect(preset).toContain(`b${PORTRAIT}${DESCRIBED_SOUND}/${VIDEO_720}${LANDSCAPE}${STANDARD}`);
			expect(preset.endsWith(FALLBACK)).toBe(true);
		}
	});

	it("names the variant by the sound yt-dlp downloaded, under the same ID", async () => {
		const download = await prepared({}, HEUTE);
		const formats = HEUTE_DESCRIBED.formats as Format[];
		const taken = (...ids: string[]) => ({
			...structuredClone(HEUTE_DESCRIBED),
			requested_formats: ids.map((id) => formats.find((format) => format.format_id === id)),
		});
		expect(download.video.metadata.variant).toBe("standard");
		// The described sound over HLS: the video of its rendition and its audio, the content ID the standard one's.
		const described = download.archiveInfo(taken("hls-2605-0", "hls-audio0-Audiodeskription-7"));
		expect(described.id).toBe(`zdf.${HEUTE}`);
		expect(download.video.metadata.variant).toBe("audio_description");
		download.archiveInfo(taken("hls-2605-3", "hls-audio0-TV_Ton-7"));
		expect(download.video.metadata.variant).toBe("standard");
		const combined = formats.find((format) => format.format_id === "http-h264_aac_mp4_http_na_na-5");
		download.archiveInfo({ ...structuredClone(HEUTE_DESCRIBED), ...combined });
		expect(download.video.metadata.variant).toBe("audio_description");
	});

	it("fails an episode whose offer ended or that ZDF no longer has as expired", async () => {
		const ended = editedDownload(LOGO, (episode) => {
			episode.availability = { vod: { visibleTo: "2026-12-19T23:59:00.000000+00:00" } };
		});
		expect(await refusal(ended)).toEqual({
			refused: "expired",
			message: "ZDF Mediathek offered this episode until 2026-12-19 23:59 UTC: it has left the Mediathek.",
		});
		// The catalog's clock decides, not the wall clock: before the end the same answer is downloaded.
		expect(await answerOf(ended, LOGO, undefined, Date.UTC(2026, 11, 19))).not.toHaveProperty("refused");
		// An end date that passed also refuses an episode ZDF already sends no video for.
		const withdrawn = editedDownload(LOGO, (episode) => {
			episode.availability = { vod: { visibleTo: "2026-12-19T23:59:00.000000+00:00" } };
			episode.currentMediaType = "NOVIDEO";
			episode.currentMedia.nodes = [];
		});
		expect(await refusal(withdrawn)).toMatchObject({ refused: "expired" });
		// Without an end date, or before it, such an answer is no refusal but a failure, retried.
		const pending = editedDownload(LOGO, (episode) => {
			episode.currentMediaType = "NOVIDEO";
			episode.currentMedia.nodes = [];
		});
		await expect(answerOf(pending, LOGO, await queuedOf(LOGO))).rejects.toMatchObject({ reason: "unavailable" });
		// It still has to be this episode.
		const elsewhere = editedDownload(LOGO, (episode) => {
			episode.availability = { vod: { visibleTo: "2026-12-19T23:59:00.000000+00:00" } };
			episode.currentMediaType = "NOVIDEO";
			episode.currentMedia.nodes = [];
			episode.smartCollection = { ...(episode.smartCollection as Body), canonical: "heute-show-104" };
		});
		await expect(answerOf(elsewhere, LOGO, await queuedOf(LOGO))).rejects.toBeInstanceOf(CatalogError);
		const unknown = {
			[downloadKey(UNKNOWN)]: () => Response.json(answers[`Episode {"canonical":"${UNKNOWN}"}`]?.body),
		};
		expect(await refusal(unknown, UNKNOWN)).toEqual({
			refused: "expired",
			message: `ZDF Mediathek no longer offers the episode ${UNKNOWN}: it has left the Mediathek.`,
		});
	});

	it("reads an episode without a video whose end date passed as gone, and one without an end date as neither", async () => {
		const withdrawn = (visibleTo: string | null) => {
			const key = `Episode {"canonical":"${LOGO}"}`;
			const body = structuredClone(answers[key]?.body) as { data: { videoByCanonical: Body } };
			Object.assign(body.data.videoByCanonical, {
				currentMediaType: "NOVIDEO",
				currentMedia: { nodes: [] },
				availability: visibleTo === null ? null : { vod: { visibleTo } },
			});
			return { [key]: () => Response.json(body) };
		};
		expect(await catalog(withdrawn("2026-12-19T23:59:00.000000+00:00")).availability?.(VIDEO)).toBe("gone");
		await expect(catalog(withdrawn(null)).availability?.(VIDEO)).rejects.toMatchObject({ reason: "incomplete" });
		await expect(catalog(withdrawn("2027-12-18T18:25:00.000000+00:00")).availability?.(VIDEO)).rejects.toMatchObject({
			reason: "incomplete",
		});
		expect(await catalog().availability?.(VIDEO)).toBe("offered");
	});

	it("reads only refused streams of an episode offered only in a region as geo-blocked", async () => {
		const regional = await prepared(
			editedDownload(LOGO, (episode) => {
				for (const media of episode.currentMedia.nodes) media.geoLocation = "DE";
			}),
		);
		const geoBlocked = {
			refused: "geo_blocked",
			message: "ZDF Mediathek offers this episode only in some countries and refused the download from here.",
		};
		expect(regional.refusalOf(failed(NO_FORMAT, [403, 403, 403]))).toEqual(geoBlocked);
		expect(regional.refusalOf(failed("ERROR: [ZDF] x: No video formats found!", ["manifest 403"]))).toEqual(geoBlocked);
		// One request answered between two refusals: a stream was reachable from here.
		expect(regional.refusalOf(failed(NO_FORMAT, [403, "ok", 403]))).toBeNull();
		expect(regional.refusalOf(failed(GEO_FAILURE))).toEqual(geoBlocked);
		// ZDF's API refused, no stream was asked: an ordinary failure, retried.
		expect(regional.refusalOf(failed(API_FORBIDDEN))).toBeNull();
		expect(regional.refusalOf(failed(NO_FORMAT, [403, null]))).toBeNull();
		expect(regional.refusalOf(failed(NO_FORMAT))).toBeNull();
		// An episode offered everywhere is geo-blocked only by yt-dlp's word.
		const anywhere = await prepared();
		expect(anywhere.refusalOf(failed(NO_FORMAT, [403, 403]))).toBeNull();
		expect(anywhere.refusalOf(failed(GEO_FAILURE))).toEqual(geoBlocked);
	});

	it("retries selector rejection during the day even for FSK 16", async () => {
		const day = await prepared(
			editedDownload(LOGO, (episode) => {
				episode.streamingOptions = { fsk: "FSK 16" };
			}),
			LOGO,
			undefined,
			DAY,
		);
		expect(day.refusalOf(failed(NO_FORMAT))).toBeNull();
	});

	it("reads an episode rated for the night only, outside its hours, without a stream as age-restricted", async () => {
		const rated = (fsk: string, clock = DAY) =>
			prepared(
				editedDownload(LOGO, (episode) => {
					episode.streamingOptions = { fsk };
				}),
				LOGO,
				undefined,
				clock,
			);
		const day = await rated("FSK 16");
		expect(day.refusalOf(failed(EMPTY))).toEqual({
			refused: "age_restricted",
			message: "ZDF Mediathek shows this episode, rated FSK 16, only at night (German time).",
		});
		// Every stream request refused.
		expect(day.refusalOf(failed(NO_FORMAT, [403, 403]))).toMatchObject({ refused: "age_restricted" });
		expect((await rated("FSK 18")).refusalOf(failed(EMPTY))).toMatchObject({ refused: "age_restricted" });
		// A stream answered, streams that failed otherwise, or another failure: an ordinary failure, retried.
		expect(day.refusalOf(failed(NO_FORMAT, ["ok"]))).toBeNull();
		expect(day.refusalOf(failed(NO_FORMAT, [503, 503]))).toBeNull();
		expect(day.refusalOf(failed(NO_FORMAT, [403, 503]))).toBeNull();
		expect(day.refusalOf(failed(NO_FORMAT, [null]))).toBeNull();
		expect(day.refusalOf(failed(API_FORBIDDEN))).toBeNull();
		// A lower rating, as recorded, is no restriction.
		expect((await rated("FSK 6")).refusalOf(failed(EMPTY))).toBeNull();
		expect((await prepared({}, LOGO, undefined, DAY)).refusalOf(failed(EMPTY))).toBeNull();
	});

	it("reads the same failure within the episode's hours, German time, as an ordinary failure", async () => {
		const rated = (fsk: string, clock: number) =>
			prepared(
				editedDownload(LOGO, (episode) => {
					episode.streamingOptions = { fsk };
				}),
				LOGO,
				undefined,
				clock,
			);
		// 01:00, 22:30 (winter, UTC+1) and 05:59 (summer, UTC+2) German time.
		for (const clock of [NOW, Date.UTC(2027, 0, 1, 21, 30), Date.UTC(2027, 6, 1, 3, 59)]) {
			const night = await rated("FSK 16", clock);
			expect(night.refusalOf(failed(EMPTY))).toBeNull();
			expect(night.refusalOf(failed(NO_FORMAT, [403, 403]))).toBeNull();
		}
		// FSK 18 from 23:00 only; 06:00 ends both.
		expect((await rated("FSK 18", Date.UTC(2027, 0, 1, 21, 30))).refusalOf(failed(EMPTY))).toMatchObject({
			refused: "age_restricted",
		});
		expect((await rated("FSK 18", Date.UTC(2027, 0, 1, 22, 0))).refusalOf(failed(EMPTY))).toBeNull();
		expect((await rated("FSK 16", Date.UTC(2027, 6, 1, 4, 0))).refusalOf(failed(EMPTY))).toMatchObject({
			refused: "age_restricted",
		});
	});

	it("leaves an outage of ZDF's API or of its token to the ordinary failure handling", async () => {
		const queued = await queuedOf(LOGO);
		await expect(
			answerOf({ [downloadKey(LOGO)]: () => new Response("", { status: 503 }) }, LOGO, queued),
		).rejects.toMatchObject({ reason: "http" });
		await expect(answerOf({ token: () => new Response("", { status: 500 }) }, LOGO, queued)).rejects.toBeInstanceOf(
			CatalogError,
		);
		await expect(
			answerOf({ [downloadKey(LOGO)]: () => Response.json({ data: {} }) }, LOGO, queued),
		).rejects.toBeInstanceOf(CatalogError);
	});

	it("never asks SponsorBlock about a ZDF episode", async () => {
		const requests: string[] = [];
		const lookup = createSponsorBlockLookup({
			version: "test",
			fetch: (async (url: string) => {
				requests.push(url);
				return new Response("[]");
			}) as typeof fetch,
		});
		expect(await lookup(VIDEO)).toBeNull();
		expect(requests).toEqual([]);
	});
});

// yt-dlp's own format selector over the formats its zdf extractor listed for the recorded episodes
// (testing/select_format.py), whatever sort is configured. Skipped visibly without a Python that imports yt-dlp,
// except in CI.

const selector = ytDlpPython();
const SELECT_FORMAT = join(import.meta.dirname, "testing", "select_format.py");

type Selected = {
	format_id: string;
	width: number;
	height: number;
	language: string;
	format_note: string;
	ext: string;
};
type Format = Record<string, unknown> & { format_id: string; height?: number; language_preference?: number };

/** The formats yt-dlp picks from info for the composed format of a download of the episode. */
async function select(
	canonical: string,
	info: Record<string, unknown>,
	format: string | null,
	sort: string[] | null,
	overrides: Record<string, unknown> = {},
): Promise<Selected[]> {
	const download = await prepared({}, canonical);
	const chosen = download.format(format, sort, overrides);
	const run = spawnSync(selector.python[0], [...selector.python.slice(1), "-I", SELECT_FORMAT], {
		input: JSON.stringify({ info, format: chosen.format, format_sort: chosen.sort }),
		encoding: "utf8",
	});
	const answer = JSON.parse(run.stdout.trim().split("\n").at(-1) ?? "{}");
	if (!answer.ok) throw new Error(`yt-dlp selected nothing: ${answer.error ?? run.stderr}`);
	return answer.formats;
}

/** The recorded description with only the formats keep leaves. */
const only = (info: Record<string, unknown>, keep: (format: Format) => boolean) => ({
	...info,
	formats: (info.formats as Format[]).filter(keep),
});
const pick = (selected: Selected[]) => selected.map(({ format_id, height }) => [format_id, height]);
const isDescribed = (format: Selected) => /^(?:ad|Audiodeskription)(?:$|,)/.test(format.format_note ?? "");
/** HLS only, as ZDF sends it where no progressive MP4 is left: video without sound and the sound separately. */
const hlsOnly = (info: Record<string, unknown>) => only(info, (format) => format.protocol !== "https");
/** The recorded formats with every 720p stream 1600 wide, as for a wider picture. */
const widened = (info: Record<string, unknown>) => ({
	...info,
	formats: (info.formats as Format[]).map((format) => (format.height === 720 ? { ...format, width: 1600 } : format)),
});
const standardOf = (selected: Selected[]) =>
	selected.every(
		(format) => !format.format_id.includes("dgs") && !/Audiodeskription|^ad$/.test(format.format_note ?? ""),
	);

describe.skipIf(!selector.available)("the formats yt-dlp picks for a ZDF episode", () => {
	it.each([
		["the default", null, null, 1080],
		["the 1080p H.264 preset", H264_1080, null, 1080],
		["the 720p H.264 preset", H264_720, null, 720],
		["the 720p preset sorted by largest size", H264_720, ["res"], 720],
		["the 1080p preset sorted towards 360p", H264_1080, ["res:360"], 1080],
		["a limit below every stream, the smallest above it", "bv[height<=200]+ba/b", null, 270],
	])(
		"keeps %s to its size with the standard rendition in an MP4",
		async (_name, format, sort, height) => {
			for (const [canonical, info] of [
				[LOGO, DESCRIBED],
				[HEUTE, HEUTE_DESCRIBED],
			] as const) {
				const selected = await select(canonical, info, format, sort);
				expect(standardOf(selected)).toBe(true);
				expect(Math.max(...selected.map((chosen) => chosen.height ?? 0))).toBe(height);
				expect(selected.every((chosen) => chosen.ext !== "webm")).toBe(true);
				expect(selected.some((chosen) => chosen.language === "deu")).toBe(true);
			}
		},
		60_000,
	);

	it("takes the standard rendition over larger sign-language and audio-description streams", async () => {
		// The standard rendition only at 360p, every other one at every size.
		const small = only(
			HEUTE_DESCRIBED,
			(format) =>
				format.format_id.includes("dgs") ||
				format.language_preference === -10 ||
				format.vcodec === "none" ||
				(format.height ?? 0) <= 360,
		);
		for (const preset of [null, H264_1080]) {
			const selected = await select(HEUTE, small, preset, ["res"]);
			expect(standardOf(selected)).toBe(true);
			expect(Math.max(...selected.map((chosen) => chosen.height ?? 0))).toBeLessThanOrEqual(360);
		}
	}, 60_000);

	it("downloads nothing rather than another rendition", async () => {
		const others = only(
			HEUTE_DESCRIBED,
			(format) => format.format_id.includes("dgs") || format.language_preference === -10,
		);
		for (const preset of [null, H264_720]) {
			await expect(select(HEUTE, others, preset, null)).rejects.toThrow("yt-dlp selected nothing");
		}
		// The standard rendition only in WebM, which the archive's MP4 cannot hold.
		const webm = only(HEUTE_DESCRIBED, (format) => format.format_id.includes("dgs") || format.ext === "webm");
		await expect(select(HEUTE, webm, null, null)).rejects.toThrow("yt-dlp selected nothing");
	}, 60_000);

	it("merges described audio with standard HLS video when no ad video exists", async () => {
		const info = only(hlsOnly(HEUTE_DESCRIBED), (format) => format.format_note !== "ad");
		for (const preset of [null, H264_720]) {
			const selected = await select(HEUTE, info, preset, null, AUDIO_DESCRIPTION);
			expect(selected[1]?.format_note).toBe("Audiodeskription");
			expect(standardOf(selected.slice(0, 1))).toBe(true);
		}
	}, 60_000);

	it("takes combined described sound when separate audio is absent", async () => {
		const combined = only(HEUTE_DESCRIBED, (f) => f.protocol === "https");
		const selected = await select(HEUTE, combined, H264_720, null, AUDIO_DESCRIPTION);
		expect(selected).toMatchObject([{ height: 720, format_note: "ad", ext: "mp4" }]);
	}, 60_000);

	it("exhausts fitting video before unknown sizes and unknown sizes before oversized video", async () => {
		const progressive = only(
			HEUTE_DESCRIBED,
			(f) => f.protocol === "https" && f.ext === "mp4" && !f.format_id.includes("dgs") && f.format_note !== "ad",
		);
		const formats = progressive.formats.map((f) =>
			f.height === 1080
				? { ...f, height: undefined, width: undefined, aspect_ratio: undefined }
				: f.height === 720
					? { ...f, width: 1600 }
					: { ...f, language_preference: -1 },
		);
		const choose = (height: number) =>
			select(
				HEUTE,
				{
					...progressive,
					formats: formats.filter((f) => !f.height || f.height === height),
				},
				H264_720,
				null,
			);
		expect((await choose(540))[0]?.height).toBe(540);
		expect((await choose(720))[0]?.height).toBeNull();
	}, 60_000);

	it("keeps the box to the HLS video and its sound separate, before any stream above the box", async () => {
		// A 1600 × 720 stream is taller than 720 nowhere but wider than the box; 960 × 540 fits it.
		for (const overrides of [{}, AUDIO_DESCRIPTION]) {
			const selected = await select(HEUTE, widened(hlsOnly(HEUTE_DESCRIBED)), H264_720, null, overrides);
			expect(pick(selected)).toEqual([
				[expect.stringMatching(/^hls-1218-/), 540],
				[expect.stringMatching(/^hls-audio0-/), null],
			]);
			expect(Math.max(...selected.map((chosen) => chosen.width ?? 0))).toBeLessThanOrEqual(1280);
		}
		// Within the box the HLS video is merged with its separate sound.
		expect(pick(await select(HEUTE, hlsOnly(HEUTE_DESCRIBED), H264_720, null))).toEqual([
			[expect.stringMatching(/^hls-2605-/), 720],
			["hls-audio0-TV_Ton-7", null],
		]);
	}, 60_000);

	it("takes normal sound yt-dlp prefers no language of, never the described one in its place", async () => {
		// The normal HLS sound in a language yt-dlp does not know, without the progressive MP4.
		const unmarked = {
			...HEUTE_DESCRIBED,
			formats: (hlsOnly(HEUTE_DESCRIBED).formats as Format[]).map((format) =>
				String(format.format_id).startsWith("hls-audio0-TV_Ton")
					? { ...format, language: "und", language_preference: -1 }
					: format,
			),
		};
		for (const preset of [null, H264_720]) {
			const selected = await select(HEUTE, unmarked, preset, null);
			expect(standardOf(selected)).toBe(true);
			expect(selected.some((chosen) => chosen.format_note === "TV Ton")).toBe(true);
		}
	}, 60_000);

	it.each([
		["the default", null, 1080],
		["the 720p H.264 preset", H264_720, 720],
		["a limit below every stream, the smallest above it", "bv[height<=200]+ba/b", 270],
	])(
		"takes the described sound with the standard picture for %s with the switch on",
		async (_name, format, height) => {
			const selected = await select(HEUTE, HEUTE_DESCRIBED, format, null, AUDIO_DESCRIPTION);
			expect(selected.some(isDescribed)).toBe(true);
			expect(selected.every((chosen) => !chosen.format_id.includes("dgs") && chosen.ext !== "webm")).toBe(true);
			expect(selected.filter((chosen) => chosen.language !== "deu")).toEqual([]);
			expect(Math.max(...selected.map((chosen) => chosen.height ?? 0))).toBe(height);
			// Over HLS too: the standard picture and separate described sound.
			const hls = await select(HEUTE, hlsOnly(HEUTE_DESCRIBED), format, null, AUDIO_DESCRIPTION);
			expect(hls.map((chosen) => chosen.format_note)).toEqual(["main", "Audiodeskription"]);
			expect(Math.max(...hls.map((chosen) => chosen.height ?? 0))).toBe(height);
			// An episode without audio description: the normal sound.
			const plain = await select(LOGO, DESCRIBED, format, null, AUDIO_DESCRIPTION);
			expect(standardOf(plain)).toBe(true);
			expect(Math.max(...plain.map((chosen) => chosen.height ?? 0))).toBe(height);
		},
		60_000,
	);

	it("takes the progressive MP4 over HLS at the same size, one request without fragments", async () => {
		expect(pick(await select(LOGO, DESCRIBED, H264_720, null))).toEqual([[expect.stringMatching(/^http-h264/), 720]]);
	}, 60_000);
});

// The real queue, catalog, archive writer and rescan with a fake yt-dlp download: it copies a generated MP4 where
// yt-dlp writes it and answers with the recorded description. ffmpeg, ffprobe and mutagen run for real and skip
// visibly where they are missing, except in CI.

const { python, available } = mediaTools();
const VTT = "WEBVTT\n\n00:00.000 --> 00:02.000\nDie Themen: Gefährliche Böller\n";
const checksum = (path: string) => createHash("sha256").update(readFileSync(path)).digest("hex");

/** One attempt of the fake download: what it answers and which file it writes. */
type Attempt = Readonly<{ failure?: YtDlpFailure; info?: Record<string, unknown>; media?: string }>;

describe.runIf(available)("downloading a ZDF episode through the queue", () => {
	let database: Database;
	let samples: Samples;
	let other: string;
	let base: string;
	let storage: Storage;
	let image: Uint8Array;

	beforeAll(async () => {
		database = await createMigratedPgliteDatabase();
		samples = mediaSamples();
		image = new Uint8Array(readFileSync(samples.cover));
		// Media of another episode: a valid MP4 with other bytes.
		other = join(samples.dir, "other.mp4");
		ffmpeg("-i", samples.sample, "-t", "1", "-c", "copy", other);
	}, 120_000);
	afterAll(async () => {
		await database.close();
	});
	beforeEach(async () => {
		for (const table of [
			"subtitle_fragment",
			"task_run_video",
			"task_run",
			"download",
			"video",
			"channel",
			"runtime_queue_entry",
		]) {
			await database.rows(sql.raw(`DELETE FROM ${table}`));
		}
		await database.rows(sql`
			INSERT INTO task_run (task_id, name, status, interruptions) VALUES ('task-1', 'download_pending', 'STARTED', 0)
		`);
		base = mkdtempSync(join(tmpdir(), "zdf-download-"));
		storage = createStorage({ mediaDir: join(base, "media"), cacheDir: join(base, "cache") });
	});

	function task(retryCount = 0): JobContext {
		return {
			taskId: "task-1",
			name: "download_pending",
			retryCount,
			progress: async () => {},
			checkpoint: async () => false,
		};
	}

	/**
	 * The recorded API for the catalog at the fixed clock, and as the network for what reads the source registry's
	 * own catalog (a rescan's channels), whose token the fixed Date keeps valid.
	 */
	function serve(overrides: Routes = {}, clock = NOW) {
		const fetch = recorded(overrides, image);
		vi.stubGlobal("fetch", fetch);
		const fixed = createZdfCatalog(createZdfClient({ fetch, now: () => RECORDED_AT }), () => clock);
		return Object.assign(fetch, { catalog: (id: string) => (sourceOfId(id) === zdf ? fixed : null) });
	}

	function setup(api: ReturnType<typeof serve>, attempts: readonly Attempt[] = [{}]) {
		const thumbs = videoThumbs({
			storage,
			appDir: samples.appDir,
			tools: {},
			fetch: async () => new Response(image),
			sleep: async () => {},
		});
		const downloads: { videoId: string; options: Record<string, unknown> }[] = [];
		const subtitleFetches: { url: string; options: unknown }[] = [];
		const ytdlp = {
			async download(videoId: string, options: Record<string, unknown> = {}) {
				const { signal: _signal, onProgress: _onProgress, ...rest } = options;
				const attempt = attempts[downloads.length] ?? {};
				downloads.push({ videoId, options: rest });
				if (attempt.failure) return { ok: false as const, failure: attempt.failure };
				const target = join(storage.cacheDir, "download", `${String(options.outputName)}.mp4`);
				mkdirSync(join(storage.cacheDir, "download"), { recursive: true });
				// Like yt-dlp, a finished file under the name is taken as already downloaded.
				if (!existsSync(target)) copyFileSync(attempt.media ?? samples.sample, target);
				return { ok: true as const, value: structuredClone(attempt.info ?? DESCRIBED) as never };
			},
			async version() {
				return { version: "2026.08.19", channel: null, releaseGitHead: null, path: "" };
			},
			async fetchText(url: string, options?: unknown) {
				subtitleFetches.push({ url, options });
				return { ok: true as const, value: VTT };
			},
			async extractInfo(url: string): Promise<never> {
				throw new Error(`yt-dlp asked to describe ${url}`);
			},
			async listEntries(url: string): Promise<never> {
				throw new Error(`yt-dlp asked to list ${url}`);
			},
		};
		const channelDeps: ChannelIndexDeps = {
			database,
			ytdlp,
			sizes: async () => ({ channel_size: 50, live_channel_size: 50, shorts_channel_size: 50 }),
			channelArt: (channelId, urls) => thumbs.channelArt(channelId, urls),
			catalog: api.catalog,
		};
		const deps: DownloaderDeps = {
			database,
			ytdlp,
			mediaDir: storage.mediaDir,
			cacheDir: storage.cacheDir,
			settings: async () => ({
				...DOWNLOAD_SETTINGS_DEFAULTS,
				sleep_interval: null,
				format: "bestvideo[height<=720]+bestaudio/best",
				subtitle: "de",
				subtitle_index: true,
			}),
			thumbs,
			python,
			tools: {},
			indexChannel: (db, channelId, fallback) =>
				indexChannel({ ...channelDeps, database: db }, channelId, { fallback }),
			catalog: api.catalog,
			now: () => Math.trunc(NOW / 1000),
		};
		const queue = async () => {
			const entries = await parseLinks(PAGE, async () => "");
			await createPendingList(
				{
					database,
					ytdlp,
					settings: async () => ({
						sleepInterval: null,
						sizes: { channel_size: 1, live_channel_size: 1, shorts_channel_size: 1 },
					}),
					videoThumb: (videoId, url) => thumbs.download(videoId, url),
					channel: async () => {
						throw new Error("a ZDF episode names its show through the catalog");
					},
					playlist: async () => null,
					isShorts: async () => false,
					timeZone: "Europe/Berlin",
					catalog: api.catalog,
					describedChannel: (data) => indexDescribedChannel(channelDeps, data),
				},
				{},
			).parseUrlList(entries);
		};
		return { deps, downloads, subtitleFetches, queue };
	}

	async function pendingRow() {
		const [row] = await database.rows(sql`SELECT status, metadata FROM download WHERE id = ${VIDEO}`);
		return row as { status: string; metadata: Record<string, unknown> } | undefined;
	}

	const stored = async () =>
		database.rows(sql`
			SELECT v.id, v.source, v.channel_id, c.name AS channel_name, c.source AS channel_source, v.title,
				v.description, extract(epoch FROM v.published)::bigint::int AS published, v.media_url, v.variant,
				v.season, v.episode, extract(epoch FROM v.available_until)::bigint::int AS available_until
			FROM video v JOIN channel c ON c.id = v.channel_id
		`);
	const expected = {
		id: VIDEO,
		source: "zdf",
		channel_id: SHOW,
		channel_name: "logo!",
		channel_source: "zdf",
		title: TITLE,
		description: expect.stringContaining("Gefährliche Böller"),
		published: BROADCAST,
		media_url: `series/logo!/Season 2026/logo! - S2026E347 - ${TITLE}.mp4`,
		variant: "standard",
		season: 2026,
		episode: 347,
		available_until: UNTIL,
	};
	const published = () => join(storage.mediaDir, `series/logo!/Season 2026/logo! - S2026E347 - ${TITLE}.mp4`);

	it("publishes <show>/<episode>.mp4 with the catalog's metadata embedded and its subtitles beside it", async () => {
		const api = serve();
		const { deps, downloads, subtitleFetches, queue } = setup(api);
		await queue();
		expect(await createDownloader(deps, task()).runQueue()).toEqual([1, 0]);

		const video = "bestvideo[height<=720][aspect_ratio>=1][height<=720]";
		expect(downloads).toEqual([
			{
				videoId: VIDEO,
				options: {
					format: expect.stringContaining(
						`${video}${STANDARD}+bestaudio${STANDARD}/b[aspect_ratio>=1][height<=720]${STANDARD}`,
					),
					formatSort: ["res:720", "lang", "proto"],
					outputName: VIDEO,
					fresh: true,
				},
			},
		]);
		expect(readdirSync(join(storage.mediaDir, "series/logo!/Season 2026")).sort()).toEqual(
			[
				`logo! - S2026E347 - ${TITLE}.de.vtt`,
				`logo! - S2026E347 - ${TITLE}.jpg`,
				`logo! - S2026E347 - ${TITLE}.mp4`,
				`logo! - S2026E347 - ${TITLE}.nfo`,
				"season.nfo",
			].sort(),
		);
		expect(subtitleFetches).toEqual([
			{
				url: "https://utstreaming.zdf.de/mtt/zdf/26/12/261218_1925_sendung_log/4/logo_181226.vtt",
				options: { anonymous: true },
			},
		]);
		expect(api.calls.some((url) => url.includes("sponsor"))).toBe(false);
		expect(await pendingRow()).toBeUndefined();

		const tags = await readArchiveTags(python, published());
		expect(JSON.parse(tags.block ?? "{}")).toMatchObject({
			schema_version: 1,
			video_id: VIDEO,
			channel_id: SHOW,
			channel_name: "logo!",
			published: "2026-12-18T18:25:00Z",
			video_url: PAGE,
			language: "de",
			variant: "standard",
			season: 2026,
			episode: 347,
			available_until: "2027-12-18T18:25:00Z",
		});
		expect(tags).toMatchObject({ title: TITLE, artist: "logo!", day: "2026-12-18T18:25:00Z" });
		expect(tags.description).toContain("Gefährliche Böller");
		expect(await stored()).toEqual([expected]);

		// A rescan of the media folder into an empty index restores the same episode under its show, without yt-dlp.
		for (const table of ["subtitle_fragment", "video", "channel", "download", "runtime_queue_entry"]) {
			await database.rows(sql.raw(`DELETE FROM ${table}`));
		}
		const rescan = maintenanceDeps(database, python, samples, { storage });
		await rescanFilesystem(rescan.deps, true);
		expect(rescan.calls).toEqual([]);
		expect(await stored()).toEqual([expected]);
	});

	it("keeps the queued broadcast time, description, season and episode when ZDF's answer no longer says them", async () => {
		const { deps, queue } = setup(serve());
		await queue();
		const api = serve(
			editedDownload(LOGO, (episode) => {
				episode.editorialDate = null;
				episode.leadParagraph = null;
				episode.teaser = null;
				episode.episodeInfo = null;
			}),
		);
		expect(await createDownloader({ ...deps, catalog: api.catalog }, task()).runQueue()).toEqual([1, 0]);
		expect(await stored()).toEqual([expected]);
		const tags = await readArchiveTags(python, published());
		expect(JSON.parse(tags.block ?? "{}")).toMatchObject({
			season: 2026,
			episode: 347,
			published: "2026-12-18T18:25:00Z",
		});
	});

	it("downloads the described sound as the same episode with the show's switch on, and only future downloads", async () => {
		const api = serve();
		// logo! has no audio description; yt-dlp's answer takes heute-show's formats of its described sound.
		const formats = HEUTE_DESCRIBED.formats as { format_id: string }[];
		const taken = ["hls-2605-0", "hls-audio0-Audiodeskription-7"].map((id) =>
			formats.find((format) => format.format_id === id),
		);
		const { deps, downloads, queue } = setup(api, [{ info: { ...DESCRIBED, requested_formats: taken } }]);
		await queue();
		await database.rows(sql`
			UPDATE channel SET overrides = overrides || '{"download_audio_description": true}'::jsonb WHERE id = ${SHOW}
		`);
		expect(await createDownloader(deps, task()).runQueue()).toEqual([1, 0]);
		expect(
			String(downloads[0]?.options.format).startsWith(
				`bestvideo[height<=720][aspect_ratio>=1][height<=720]${PICTURE}+bestaudio${DESCRIBED_SOUND}`,
			),
		).toBe(true);
		const described = { ...expected, variant: "audio_description" };
		expect(await stored()).toEqual([described]);
		const tags = await readArchiveTags(python, published());
		expect(JSON.parse(tags.block ?? "{}")).toMatchObject({ video_id: VIDEO, variant: "audio_description" });
		// A rescan restores it as the same episode with its sound.
		for (const table of ["subtitle_fragment", "video", "channel", "download", "runtime_queue_entry"]) {
			await database.rows(sql.raw(`DELETE FROM ${table}`));
		}
		const rescan = maintenanceDeps(database, python, samples, { storage });
		await rescanFilesystem(rescan.deps, true);
		expect(await stored()).toEqual([described]);
	});

	it("files an episode without audio description as standard with the switch on", async () => {
		const api = serve();
		const { deps, queue } = setup(api);
		await queue();
		await database.rows(sql`
			UPDATE channel SET overrides = overrides || '{"download_audio_description": true}'::jsonb WHERE id = ${SHOW}
		`);
		expect(await createDownloader(deps, task()).runQueue()).toEqual([1, 0]);
		expect(await stored()).toEqual([expected]);
	});

	it("never publishes a file whose identity check failed, also when a retry finds it", async () => {
		const api = serve();
		const wrong = { ...DESCRIBED, _old_archive_ids: ["zdf 261218_2230_sendung_hsh"] };
		const { deps, downloads, queue } = setup(api, [{ info: wrong, media: other }, {}]);
		await queue();
		expect(await createDownloader(deps, task()).runQueue()).toEqual([0, 1]);
		expect((await pendingRow())?.metadata.message).toBe("Could not prepare MP4 archive metadata");
		expect(existsSync(join(storage.cacheDir, "download", `${VIDEO}.mp4`))).toBe(false);
		expect(await createDownloader(deps, task(1)).runQueue()).toEqual([1, 0]);
		expect(downloads).toHaveLength(2);
		const probe = (path: string) =>
			spawnSync("ffprobe", ["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", path], {
				encoding: "utf8",
			}).stdout.trim();
		expect(Number(probe(published()))).toBeCloseTo(Number(probe(samples.sample)), 0);
		expect(Number(probe(published()))).not.toBeCloseTo(Number(probe(other)), 0);
		expect(checksum(other)).not.toBe(checksum(samples.sample));
	});

	it("refuses an episode whose offer ended by the catalog's clock, not the wall clock", async () => {
		const { deps, downloads, queue } = setup(serve());
		await queue();
		const api = serve({}, Date.UTC(2028, 0, 1));
		expect(await createDownloader({ ...deps, catalog: api.catalog }, task()).runQueue()).toEqual([0, 0]);
		expect(downloads).toEqual([]);
		expect((await pendingRow())?.metadata).toMatchObject({
			message: "ZDF Mediathek offered this episode until 2027-12-18 18:25 UTC: it has left the Mediathek.",
			failure_reason: "expired",
		});
		expect((await pendingRow())?.metadata).not.toHaveProperty("retry_task_id");
		// A day later the next full run leaves it alone; only a retry by hand asks again.
		await database.rows(sql`DELETE FROM task_run_video`);
		await claimRunVideos(
			database,
			"task-1",
			{ autoOnly: false },
			{ now: Math.trunc(NOW / 1000) + 86_400, resumed: false },
		);
		expect(await database.rows(sql`SELECT video_id FROM task_run_video`)).toEqual([]);
	});

	it("reads every refused stream of an episode offered only in a region as geo-blocked", async () => {
		const api = serve(
			editedDownload(LOGO, (episode) => {
				for (const media of episode.currentMedia.nodes) media.geoLocation = "DACH";
			}),
		);
		const refused = { ...failure(NO_FORMAT), ...failed(NO_FORMAT, [403, 403]) };
		const { deps, downloads, queue } = setup(api, [{ failure: refused }]);
		await queue();
		expect(await createDownloader(deps, task()).runQueue()).toEqual([0, 0]);
		expect(downloads).toHaveLength(1);
		expect((await pendingRow())?.metadata).toMatchObject({ failure_reason: "geo_blocked" });
	});

	it("retries an episode whose API request was refused, and one whose API failed", async () => {
		const { deps, queue } = setup(serve(), [{ failure: failure(API_FORBIDDEN) }]);
		await queue();
		expect(await createDownloader(deps, task()).runQueue()).toEqual([0, 1]);
		const row = await pendingRow();
		expect(row?.metadata).toMatchObject({ message: API_FORBIDDEN, retry_task_id: "task-1" });
		expect(row?.metadata).not.toHaveProperty("failure_reason");
		const down = serve({ [downloadKey(LOGO)]: () => new Response("", { status: 502 }) });
		expect(await createDownloader({ ...deps, catalog: down.catalog }, task(1)).runQueue()).toEqual([0, 1]);
		expect((await pendingRow())?.metadata).not.toHaveProperty("failure_reason");
	});

	it("leaves an episode rated for the night only to the daily retry, which may meet it at night", async () => {
		const api = serve(
			editedDownload(LOGO, (episode) => {
				episode.streamingOptions = { fsk: "FSK 16" };
			}),
			DAY,
		);
		const { deps, queue } = setup(api, [{ failure: failure(EMPTY) }]);
		await queue();
		expect(await createDownloader(deps, task()).runQueue()).toEqual([0, 0]);
		expect((await pendingRow())?.metadata).toMatchObject({ failure_reason: "age_restricted" });
		await database.rows(sql`DELETE FROM task_run_video`);
		await claimRunVideos(
			database,
			"task-1",
			{ autoOnly: false },
			{ now: Math.trunc(NOW / 1000) + 86_400, resumed: false },
		);
		expect(await database.rows(sql`SELECT video_id FROM task_run_video`)).toEqual([{ video_id: VIDEO }]);
	});
});
