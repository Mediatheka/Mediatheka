import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	copyFileSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmdirSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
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
import { deleteVideo } from "../../../features/videos/service.ts";
import type { Database } from "../../db/client.ts";
import { createMigratedPgliteDatabase } from "../../db/pglite.ts";
import type { JobContext } from "../../jobs/index.ts";
import { readArchiveTags, writeArchiveTags } from "../../media-tools/archive-tags.ts";
import { mediaTools } from "../../media-tools/testing.ts";
import { createStorage, type Storage } from "../../storage/index.ts";
import { failure, type YtDlpFailure } from "../../ytdlp/errors.ts";
import { DOWNLOAD_SETTINGS_DEFAULTS } from "../../ytdlp/index.ts";
import { ytDlpPython } from "../../ytdlp/testing/harness.ts";
import {
	ard,
	type CatalogDownload,
	CatalogError,
	type CatalogVideo,
	type DownloadRefusal,
	parseLinks,
	sourceOfId,
} from "../index.ts";
import { createArdCatalog } from "./catalog.ts";
import { API, createArdClient, type Fetch } from "./client.ts";

// Downloading ARD episodes against answers recorded on 2026-12-20 (fixtures/download-answers.json, trimmed to the
// fields read): the episode page and show of an NDR report, the pages of a Smilla episode that ARD offers only in
// Germany, standard and with audio description (both hold the same renditions with every audio), and yt-dlp
// 2026.08.19's description of the NDR report (yt-dlp -J). The 404 of an unknown episode comes from
// fixtures/answers.json. Restricted pages are the recorded ones edited, as no recorded episode is one; yt-dlp's
// failures are its own messages: the ARD extractor's age check, yt-dlp's geo restriction error and what it says
// once every format check failed. Nothing here calls the network.

const NDR = "Y3JpZDovL25kci5kZS8wNjJjZGE2My1hNTY4LTQ5YjktODUwOS0yMDJmNmY0NzJlMzc";
const NDR_SHOW = "Y3JpZDovL25kci5kZS8xMDIz";
const SMILLA_1 = "Y3JpZDovL2FyZC5kZS9wbGFuQVJEX2Y5MTJhZTA2LWIyNDgtNDlmYS04ODNkLWRhMWVjNjM2YzNkZV9nYW56ZVNlbmR1bmc";
const SMILLA_1_AD = `${SMILLA_1}vYXVkaW9kZXNrcmlwdGlvbg`;
const UNKNOWN = "Y3JpZDovL2V4YW1wbGUuY29tL25vLXN1Y2gtaXRlbQ";
const VIDEO = `ard.${NDR}`;
const SHOW = `ard.${NDR_SHOW}`;
const TITLE = "Doku zeigt Entstehung des Holocaust-Mahnmals in Hannover";
const PAGE = `https://www.ardmediathek.de/video/${NDR}`;
// The catalog's clock in every test: after the recording, before the Smilla episode's offer ends (2027-03-14).
const NOW = Date.UTC(2027, 0, 1);
const BROADCAST = 1797445800;

const AGE_FAILURE =
	"ERROR: [ARDBetaMediathek] Y3JpZDovL25kci5kZS8wNjJjZGE2My1hNTY4LTQ5YjktODUwOS0yMDJmNmY0NzJlMzc: This video is only available for age verified users or after 22:00. Use --cookies-from-browser or --cookies for the authentication. See  https://github.com/yt-dlp/yt-dlp/wiki/FAQ#how-do-i-pass-cookies-to-yt-dlp  for how to manually pass cookies. Also see  https://github.com/yt-dlp/yt-dlp/wiki/Extractors#exporting-youtube-cookies  for tips on effectively exporting YouTube cookies";
const GEO_FAILURE =
	"ERROR: [ARDBetaMediathek] 11731543: This video is not available from your location due to geo restriction";
// What yt-dlp says once every format check failed, whatever the streams answered.
const NO_FORMAT =
	"ERROR: [ARDBetaMediathek] 11606183: Requested format is not available. Use --list-formats for a list of available formats";
// A refused request of ARD's API, before any stream was asked for.
const API_FORBIDDEN =
	"ERROR: [ARDBetaMediathek] Y3JpZDovL2FyZC5kZS9wbGFuQVJE: Unable to download JSON metadata: HTTP Error 403: Forbidden";

type Answer = { status: number; body: unknown };
const recordedAnswers = JSON.parse(
	readFileSync(join(import.meta.dirname, "fixtures", "download-answers.json"), "utf8"),
) as {
	api: Record<string, Answer>;
	ytdlp: Record<string, Record<string, unknown>>;
};
const linkAnswers = JSON.parse(readFileSync(join(import.meta.dirname, "fixtures", "answers.json"), "utf8")) as Record<
	string,
	Answer
>;
const api: Record<string, Answer> = { ...linkAnswers, ...recordedAnswers.api };
const DESCRIBED = recordedAnswers.ytdlp[PAGE] as Record<string, unknown>;

const itemUrl = (id: string) => `${API}/pages/ard/item/${id}?embedded=true&mcV6=true`;

type Page = { widgets: Record<string, unknown>[]; tracking?: unknown };

/** The recorded page of an episode, its player changed, as ARD would send it for a restricted episode. */
function itemBody(id: string, change: Record<string, unknown> = {}): Page {
	const body = structuredClone(api[itemUrl(id)]?.body) as Page;
	Object.assign(body.widgets[0] as Record<string, unknown>, change);
	return body;
}

function editedItem(id: string, change: Record<string, unknown>): () => Response {
	const body = itemBody(id, change);
	return () => Response.json(body);
}

type Media = {
	url: string;
	mimeType: string;
	maxHResolutionPx?: number;
	maxVResolutionPx?: number;
	audios: { kind: string; languageCode: string }[];
};
type Streams = { kind: string; media: Media[] }[];

/** The recorded page with only the renditions keep leaves, each changed by change. */
function withMedia(
	id: string,
	keep: (media: Media) => boolean,
	change: (media: Media) => Media = (media) => media,
): Page {
	const player = itemBody(id).widgets[0] as { mediaCollection: { embedded: { streams: Streams } } };
	const embedded = player.mediaCollection.embedded;
	const streams = embedded.streams.map((stream) => ({ ...stream, media: stream.media.filter(keep).map(change) }));
	return itemBody(id, { mediaCollection: { embedded: { ...embedded, streams } } });
}

/** The recorded API: every request is logged; one without a recording fails, artwork answers with an image. */
function recorded(overrides: Record<string, () => Response> = {}, image?: Uint8Array): Fetch & { calls: string[] } {
	const calls: string[] = [];
	const fetch = async (url: string) => {
		calls.push(url);
		const override = overrides[url];
		if (override) return override();
		const answer = api[url];
		if (answer) return new Response(answer.body === null ? "" : JSON.stringify(answer.body), { status: answer.status });
		if (image && url.startsWith("https://api.ardmediathek.de/image-service/")) return new Response(image);
		throw new Error(`no recorded ARD answer for ${url}`);
	};
	return Object.assign(fetch, { calls });
}

function catalog(overrides: Record<string, () => Response> = {}) {
	return createArdCatalog(createArdClient({ fetch: recorded(overrides) }), () => NOW);
}

/** The queue row's view of an episode, as the queue took it from the recorded page. */
async function queuedOf(id: string): Promise<CatalogVideo> {
	return catalog().video(`ard.${id}`);
}

async function answerOf(overrides: Record<string, () => Response>, id: string, queued?: CatalogVideo) {
	return catalog(overrides).download?.(`ard.${id}`, queued ?? (await queuedOf(id)));
}

async function prepared(
	overrides: Record<string, () => Response> = {},
	id = NDR,
	queued?: CatalogVideo,
): Promise<CatalogDownload> {
	const answer = await answerOf(overrides, id, queued);
	if (!answer || "refused" in answer) throw new Error(`no download: ${JSON.stringify(answer)}`);
	return answer;
}

async function refusal(overrides: Record<string, () => Response>, id = NDR): Promise<DownloadRefusal> {
	const answer = await answerOf(overrides, id, id === UNKNOWN ? await queuedOf(NDR) : undefined);
	if (!answer || !("refused" in answer)) throw new Error("the catalog did not refuse");
	return answer;
}

/** A failed download as the downloader hands it to the catalog. */
type Request = number | null | "ok" | "manifest 403";
/** A failed download as the downloader hands it to the catalog: its stream requests by status, "ok" for answered. */
const failed = (message: string, requests: Request[] = []) => ({
	message,
	streams: requests.map((request, index) =>
		request === "manifest 403"
			? { kind: "manifest" as const, formatId: null, ok: false, status: 403 }
			: {
					kind: "stream" as const,
					formatId: `http-main-${index}`,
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
const MAIN = "[format_id~='^(?:hls|http)-main(?:-|$)']";
const PLAIN = `${MAIN}[language!*=?-]`;
const GERMAN = "[language_preference>0]";
// A preset's box as filters on ARD's combined streams, landscape and portrait.
const box = (long: number, short: number) => [
	`[aspect_ratio>=1][width<=${long}][height<=${short}]`,
	`[aspect_ratio<1][width<=${short}][height<=${long}]`,
];

describe("an ARD episode for the downloader", () => {
	it("is described by its page, and yt-dlp's answer is checked and renamed to the stored episode", async () => {
		const download = await prepared();
		expect(download.video).toMatchObject({
			id: VIDEO,
			info: { title: TITLE, channel_id: SHOW, channel: "Hallo Niedersachsen", timestamp: BROADCAST },
			metadata: { variant: "standard", season: null, episode: null, available_until: 1860604200 },
		});
		const meta = download.archiveInfo(structuredClone(DESCRIBED));
		expect(meta).toMatchObject({
			id: VIDEO,
			title: TITLE,
			channel_id: SHOW,
			channel: "Hallo Niedersachsen",
			uploader: "Hallo Niedersachsen",
			// The broadcast time of the page, not yt-dlp's (1797447388).
			timestamp: BROADCAST,
			description: expect.stringContaining("Margot Kleinberger"),
			language: "de",
			tags: [],
			categories: [],
		});
		expect(DESCRIBED.timestamp).not.toBe(BROADCAST);
		expect(meta).not.toHaveProperty("upload_date");
		expect(Object.keys(meta.subtitles as object)).toEqual(["de"]);
		expect(meta.thumbnail).toMatch(
			/^https:\/\/api\.ardmediathek\.de\/image-service\/images\/urn:ard:image:c6270190ced54541\?w=1920/,
		);
		expect(() => download.archiveInfo({ ...DESCRIBED, display_id: SMILLA_1 })).toThrow(
			`yt-dlp downloaded the ARD episode 11731543 (${SMILLA_1}), not 11731543 (${NDR})`,
		);
	});

	it("refuses yt-dlp's answer for another episode, which it still names by the requested URL", async () => {
		const download = await prepared();
		// yt-dlp takes display_id from the URL it was given and the numeric ID from the page it then received.
		expect(() => download.archiveInfo({ ...DESCRIBED, id: "11606183" })).toThrow(
			`yt-dlp downloaded the ARD episode 11606183 (${NDR}), not 11731543 (${NDR})`,
		);
	});

	it("fails the download of an episode whose page names no content ID instead of skipping the check", async () => {
		const page = itemBody(NDR);
		delete page.tracking;
		const answer = answerOf({ [itemUrl(NDR)]: () => Response.json(page) }, NDR, await queuedOf(NDR));
		await expect(answer).rejects.toBeInstanceOf(CatalogError);
		await expect(answer).rejects.toThrow(`ARD Mediathek sent no content ID for episode ${NDR}`);
	});

	it("takes the broadcast time and description a page leaves out from the queue row, never from yt-dlp", async () => {
		const queued = await queuedOf(NDR);
		const page = { [itemUrl(NDR)]: editedItem(NDR, { broadcastedOn: null, synopsis: null }) };
		const download = await prepared(page, NDR, queued);
		expect(download.video.info.timestamp).toBe(BROADCAST);
		expect(download.video.metadata.description).toEqual(expect.stringContaining("Margot Kleinberger"));
		const meta = download.archiveInfo(structuredClone(DESCRIBED));
		expect([meta.timestamp, meta.description]).toEqual([BROADCAST, queued.metadata.description]);
		// Neither the page nor the queue row says it: no publication time at all rather than yt-dlp's.
		const unknown = await prepared(page, NDR, {
			...queued,
			info: { ...queued.info, timestamp: undefined as never },
			metadata: { ...queued.metadata, description: null },
		});
		const bare = unknown.archiveInfo(structuredClone(DESCRIBED));
		for (const field of ["timestamp", "upload_date", "release_year", "description"]) {
			expect(bare).not.toHaveProperty(field);
		}
	});

	it("keeps a preset's box and short side before any configured sort and a standard episode's plain audio", async () => {
		const standard = await prepared();
		expect(standard.format(null, null)).toEqual({
			format: `(bv*+ba/b)${PLAIN}`,
			sort: ["lang", "res", "proto"],
		});
		// Without a preset the configured sort decides the size, as for YouTube.
		expect(standard.format(null, ["res:360"])).toEqual({
			format: `(bv*+ba/b)${PLAIN}`,
			sort: ["lang", "res:360", "res", "proto"],
		});
		// Within the box German before other plain audio; above it the smallest, the language only breaking ties.
		const [landscape, portrait] = box(1280, 720);
		expect(standard.format(H264_720, ["res"])).toEqual({
			format: [
				`(${H264_720})${landscape}${PLAIN}${GERMAN}`,
				`(${H264_720})${portrait}${PLAIN}${GERMAN}`,
				`(${H264_720})${landscape}${PLAIN}`,
				`(${H264_720})${portrait}${PLAIN}`,
				`b${PLAIN}`,
			].join("/"),
			sort: ["res:720", "lang", "res", "proto"],
		});
		// A limit on one side only bounds that side.
		expect(standard.format("bv[height<=480]+ba/b", null).format).toContain(
			"(bv[height<=480]+ba/b)[aspect_ratio>=1][height<=480]",
		);
		// Another variant prefers its own audio, and takes any rendition rather than none.
		const described = await prepared({}, SMILLA_1_AD);
		const own = `${MAIN}[language*=description]`;
		const [wide, tall] = box(1920, 1080);
		expect(described.format(H264_1080, null)).toEqual({
			format: [
				`(${H264_1080})${wide}${own}`,
				`(${H264_1080})${tall}${own}`,
				`(${H264_1080})${wide}`,
				`(${H264_1080})${tall}`,
				`b${own}`,
				"b",
			].join("/"),
			sort: ["res:1080", "proto"],
		});
	});

	it("fails an episode ARD shows only to age-verified accounts or at night, before yt-dlp is asked", async () => {
		expect(
			await refusal({ [itemUrl(NDR)]: editedItem(NDR, { blockedByFsk: true, maturityContentRating: "FSK18" }) }),
		).toEqual({
			refused: "age_restricted",
			message:
				"ARD Mediathek shows this episode, rated FSK18, only to age-verified accounts or between 22:00 and 06:00 German time.",
		});
		expect(
			await refusal({
				[itemUrl(NDR)]: editedItem(NDR, { blockedByLoginOnly: true, loginOnlyAfter: "22:00", loginOnlyUntil: "06:00" }),
			}),
		).toEqual({
			refused: "age_restricted",
			message: "ARD Mediathek shows this episode only to signed-in, age-verified accounts (after 22:00, until 06:00).",
		});
		// The extractor's own check, should the page say nothing.
		expect((await prepared()).refusalOf(failed(failure(AGE_FAILURE).message))).toMatchObject({
			refused: "age_restricted",
		});
	});

	it("fails an episode whose offer ended or whose page is gone as expired", async () => {
		expect(await refusal({ [itemUrl(NDR)]: editedItem(NDR, { availableTo: "2026-12-19T23:59:00Z" }) })).toEqual({
			refused: "expired",
			message: "ARD Mediathek offered this episode until 2026-12-19 23:59 UTC: it has left the Mediathek.",
		});
		expect(await refusal({}, UNKNOWN)).toEqual({
			refused: "expired",
			message: `ARD Mediathek no longer offers the episode ${UNKNOWN}: it has left the Mediathek.`,
		});
	});

	it("reads only refused streams of an episode offered only in Germany as geo-blocked", async () => {
		const germany = await prepared({}, SMILLA_1);
		const geoBlocked = {
			refused: "geo_blocked",
			message: "ARD Mediathek offers this episode only in Germany and refused the download from here.",
		};
		// Every format check refused: yt-dlp's message says only that no format is left.
		expect(germany.refusalOf(failed(NO_FORMAT, [403, 403, 403]))).toEqual(geoBlocked);
		// The HLS manifest refused, which leaves no format at all.
		expect(
			germany.refusalOf(failed("ERROR: [ARDBetaMediathek] 11606183: No video formats found!", ["manifest 403"])),
		).toEqual(geoBlocked);
		// One check answered between two refusals, as the driver records it: a stream was reachable from here.
		expect(
			germany.refusalOf(failed("ERROR: unable to download video data: HTTP Error 403: Forbidden", [403, "ok", 403])),
		).toBeNull();
		expect(germany.refusalOf(failed(GEO_FAILURE))).toEqual(geoBlocked);
		// ARD's API refused, no stream was asked: an ordinary failure, retried.
		expect(germany.refusalOf(failed(API_FORBIDDEN))).toBeNull();
		// A stream that failed otherwise is no evidence.
		expect(germany.refusalOf(failed(NO_FORMAT, [403, null]))).toBeNull();
		expect(germany.refusalOf(failed(NO_FORMAT))).toBeNull();
		const anywhere = await prepared();
		expect(anywhere.refusalOf(failed(NO_FORMAT, [403]))).toBeNull();
		expect(anywhere.refusalOf(failed(GEO_FAILURE))).toEqual(geoBlocked);
	});

	it("leaves an outage of ARD's API to the ordinary failure handling", async () => {
		await expect(
			answerOf({ [itemUrl(NDR)]: () => new Response("", { status: 503 }) }, NDR, await queuedOf(NDR)),
		).rejects.toBeInstanceOf(CatalogError);
	});

	it("never asks SponsorBlock about an ARD episode", async () => {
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

// yt-dlp's own ARD extractor and format selector over the recorded pages (testing/select_format.py), whatever sort is
// configured. Skipped visibly without a Python that imports yt-dlp, except in CI.

const selector = ytDlpPython();
const SELECT_FORMAT = join(import.meta.dirname, "testing", "select_format.py");

type Selected = { format_id: string; width: number; height: number; language: string; url: string };

/** The renditions yt-dlp picks from page for the composed format of a download of id. */
async function select(id: string, page: Page, format: string | null, sort: string[] | null): Promise<Selected[]> {
	const download = await prepared({ [itemUrl(id)]: () => Response.json(page) }, id);
	const chosen = download.format(format, sort);
	const run = spawnSync(selector.python[0], [...selector.python.slice(1), "-I", SELECT_FORMAT], {
		input: JSON.stringify({
			page,
			url: `https://www.ardmediathek.de/video/${id}`,
			format: chosen.format,
			format_sort: chosen.sort,
		}),
		encoding: "utf8",
	});
	const answer = JSON.parse(run.stdout.trim().split("\n").at(-1) ?? "{}");
	if (!answer.ok) throw new Error(`yt-dlp selected nothing: ${answer.error ?? run.stderr}`);
	return answer.formats;
}

const pick = (selected: Selected[]) => selected.map(({ format_id, height, language }) => [format_id, height, language]);

describe.skipIf(!selector.available)("the formats yt-dlp picks for an ARD episode", () => {
	const ndr = itemBody(NDR);

	it.each([
		["the default", null, null, 1080],
		["the 1080p H.264 preset", H264_1080, null, 1080],
		["the 720p H.264 preset", H264_720, null, 720],
		["the 720p preset sorted by largest size", H264_720, ["res"], 720],
		["the 1080p preset sorted towards 360p", H264_1080, ["res:360"], 1080],
		["a limit below every stream, the smallest above it", "bv[height<=240]+ba/b", null, 360],
	])(
		"keeps %s to its size with the progressive MP4",
		async (_name, format, sort, height) => {
			const [chosen, ...more] = await select(NDR, ndr, format, sort);
			expect(more).toEqual([]);
			expect([chosen?.format_id.startsWith("http-main"), chosen?.height, chosen?.language]).toEqual([
				true,
				height,
				"deu",
			]);
		},
		60_000,
	);

	it("takes an episode's only progressive file, which yt-dlp names http-main", async () => {
		const sole = withMedia(NDR, (media) => media.mimeType === "video/mp4" && media.maxVResolutionPx === 720);
		expect(pick(await select(NDR, sole, null, null))).toEqual([["http-main", 720, "deu"]]);
	}, 60_000);

	it("downloads a standard episode with its plain audio, not a larger described rendition", async () => {
		const mixed = withMedia(
			SMILLA_1,
			(media) =>
				(media.audios[0]?.kind === "standard" &&
					media.audios[0]?.languageCode === "deu" &&
					media.maxVResolutionPx === 360) ||
				(media.audios[0]?.kind === "audio-description" && media.maxVResolutionPx === 1080),
		);
		expect(pick(await select(SMILLA_1, mixed, null, null))).toEqual([["http-main-1", 360, "deu"]]);
		// Every rendition of the recorded page: the plain German one, at the preset's size.
		const [chosen] = await select(SMILLA_1, itemBody(SMILLA_1), H264_1080, ["res"]);
		expect([chosen?.height, chosen?.language, chosen?.url]).toEqual([
			1080,
			"deu",
			expect.stringContaining("sendeton_1920x1080"),
		]);
	}, 60_000);

	it("keeps the 720p preset to its 1280 × 720 box with a stream wider than it", async () => {
		// The 720p rendition made 1600 × 720: as tall as the box allows, wider than it.
		const wide = withMedia(
			NDR,
			(media) => media.mimeType === "video/mp4" && [540, 720].includes(media.maxVResolutionPx ?? 0),
			(media) => (media.maxVResolutionPx === 720 ? { ...media, maxHResolutionPx: 1600 } : media),
		);
		const [chosen] = await select(NDR, wide, H264_720, null);
		expect([chosen?.width, chosen?.height]).toEqual([960, 540]);
	}, 60_000);

	it("falls back to the smallest stream above a preset's box, whatever its language", async () => {
		// Above a 360p box: English at 540p and German at 720p; the size decides, not the language.
		const above = withMedia(SMILLA_1, (media) => /_(?:originalversion_960x540|sendeton_1280x720)-/.test(media.url));
		const H264_360 = H264_720.replaceAll("1280", "640").replaceAll("720", "360");
		const [chosen] = await select(SMILLA_1, above, H264_360, null);
		expect([chosen?.height, chosen?.language]).toEqual([540, "eng"]);
		// Within the box German comes first, at any size there.
		const within = withMedia(SMILLA_1, (media) => /_(?:originalversion_960x540|sendeton_640x360)-/.test(media.url));
		const [german] = await select(SMILLA_1, within, H264_720, null);
		expect([german?.height, german?.language]).toEqual([360, "deu"]);
	}, 60_000);

	it("downloads an episode with audio description with its described audio", async () => {
		const [chosen] = await select(SMILLA_1_AD, itemBody(SMILLA_1_AD), H264_720, null);
		expect([chosen?.height, chosen?.language, chosen?.url]).toEqual([
			720,
			"deu-audio-description",
			expect.stringContaining("audiodeskription_1280x720"),
		]);
	}, 60_000);
});

// The real queue, catalog, archive writer and rescan with a fake yt-dlp download: it copies a generated MP4 where
// yt-dlp writes it and answers with the recorded description. ffmpeg, ffprobe and mutagen run for real and skip
// visibly where they are missing, except in CI.

const { python, available } = mediaTools();
const VTT = "WEBVTT\n\n00:00.000 --> 00:02.000\nAls Mitte der 1990er-Jahre das Mahnmal entsteht\n";
const checksum = (path: string) => createHash("sha256").update(readFileSync(path)).digest("hex");

/** One attempt of the fake download: what it answers and which file it writes. */
type Attempt = Readonly<{ failure?: YtDlpFailure; info?: Record<string, unknown>; media?: string }>;

describe.runIf(available)("downloading an ARD episode through the queue", () => {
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
		base = mkdtempSync(join(tmpdir(), "ard-download-"));
		storage = createStorage({ mediaDir: join(base, "media"), cacheDir: join(base, "cache") });
	});
	afterEach(() => {
		vi.unstubAllGlobals();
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
	 * own catalog (a rescan's channels), whose clock nothing here depends on.
	 */
	function serve(overrides: Record<string, () => Response> = {}, clock = NOW) {
		const fetch = recorded(overrides, image);
		vi.stubGlobal("fetch", fetch);
		const fixed = createArdCatalog(createArdClient({ fetch }), () => clock);
		return Object.assign(fetch, { catalog: (id: string) => (sourceOfId(id) === ard ? fixed : null) });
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
						throw new Error("an ARD episode names its show through the catalog");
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
		source: "ard",
		channel_id: SHOW,
		channel_name: "Hallo Niedersachsen",
		channel_source: "ard",
		title: TITLE,
		description: expect.stringContaining("Margot Kleinberger"),
		published: BROADCAST,
		media_url: `series/Hallo Niedersachsen/Season 2026/Hallo Niedersachsen - 2026-12-16 - ${TITLE}.mp4`,
		variant: "standard",
		season: null,
		episode: null,
		available_until: 1860604200,
	};
	const published = () =>
		join(storage.mediaDir, `series/Hallo Niedersachsen/Season 2026/Hallo Niedersachsen - 2026-12-16 - ${TITLE}.mp4`);

	it("downloads a deleted film to the same path", async () => {
		const { deps, queue } = setup(serve());
		const index = deps.indexChannel;
		const downloader = (taskId: string) =>
			createDownloader(
				{
					...deps,
					indexChannel: async (...args) => {
						const channel = await index(...args);
						await args[0].rows(sql`UPDATE channel SET kind='films' WHERE id=${SHOW}`);
						return { ...channel, kind: "films" as const };
					},
				},
				{ ...task(), taskId },
			);
		await queue();
		expect(await downloader("task-1").runQueue()).toEqual([1, 0]);
		const path = String((await stored())[0]?.media_url);
		expect(path).toMatch(/^films\//);
		const poster = join(storage.mediaDir, path, "..", "poster.jpg");
		writeFileSync(poster, "foreign artwork");
		for (const taskId of ["task-2", "task-3"]) {
			expect(await deleteVideo(database, storage.mediaDir, VIDEO)).toBe(true);
			expect(readFileSync(poster, "utf8")).toBe("foreign artwork");
			await database.rows(sql`UPDATE task_run SET status='SUCCESS'`);
			await database.rows(
				sql`INSERT INTO task_run(task_id,name,status,interruptions) VALUES (${taskId},'download_pending','STARTED',0)`,
			);
			await queue();
			expect((await pendingRow())?.status).toBe("pending");
			expect(await downloader(taskId).runQueue()).toEqual([1, 0]);
			expect((await stored())[0]?.media_url).toBe(path);
			expect(existsSync(join(storage.mediaDir, path))).toBe(true);
			expect(readFileSync(poster, "utf8")).toBe("foreign artwork");
		}
	});

	it("commits the download despite a blocked NFO and repairs it on rescan", async () => {
		const { deps, queue } = setup(serve());
		await queue();
		const blocked = join(storage.mediaDir, "series/Hallo Niedersachsen/tvshow.nfo");
		const version = deps.ytdlp.version;
		deps.ytdlp.version = async () => {
			mkdirSync(blocked, { recursive: true });
			return version();
		};
		expect(await createDownloader(deps, task()).runQueue()).toEqual([1, 0]);
		expect(await stored()).toEqual([expected]);
		expect(await pendingRow()).toBeUndefined();
		expect(existsSync(published())).toBe(true);
		const rescan = maintenanceDeps(database, python, samples, { storage });
		expect(await rescanFilesystem(rescan.deps, true)).toContain("Expected a regular library sidecar");
		rmdirSync(blocked);
		expect(await rescanFilesystem(rescan.deps, true)).toBe("All files indexed.");
		expect(readFileSync(blocked, "utf8")).toContain("<tvshow>");
	});

	it("publishes <show>/<episode>.mp4 with the catalog's metadata embedded and its subtitles beside it", async () => {
		const api = serve();
		const { deps, downloads, subtitleFetches, queue } = setup(api);
		await queue();
		expect(await createDownloader(deps, task()).runQueue()).toEqual([1, 0]);

		const preset = "bestvideo[height<=720]+bestaudio/best";
		const [landscape, portrait] = ["[aspect_ratio>=1][height<=720]", "[aspect_ratio<1][width<=720]"];
		expect(downloads).toEqual([
			{
				videoId: VIDEO,
				options: {
					format: [
						`(${preset})${landscape}${PLAIN}${GERMAN}`,
						`(${preset})${portrait}${PLAIN}${GERMAN}`,
						`(${preset})${landscape}${PLAIN}`,
						`(${preset})${portrait}${PLAIN}`,
						`b${PLAIN}`,
					].join("/"),
					formatSort: ["res:720", "lang", "proto"],
					outputName: VIDEO,
					fresh: true,
				},
			},
		]);
		expect(existsSync(published())).toBe(true);
		expect(readdirSync(join(storage.mediaDir, "series/Hallo Niedersachsen/Season 2026")).sort()).toEqual(
			[
				`Hallo Niedersachsen - 2026-12-16 - ${TITLE}.de.vtt`,
				`Hallo Niedersachsen - 2026-12-16 - ${TITLE}.jpg`,
				`Hallo Niedersachsen - 2026-12-16 - ${TITLE}.mp4`,
				`Hallo Niedersachsen - 2026-12-16 - ${TITLE}.nfo`,
				"season.nfo",
			].sort(),
		);
		expect(subtitleFetches).toEqual([
			{
				url: "https://api.ardmediathek.de/player-service/subtitle/webvtt/urn:ard:subtitle:b58c621f753095d4.vtt",
				options: { anonymous: true },
			},
		]);
		expect(api.calls.some((url) => url.includes("sponsor"))).toBe(false);
		expect(await pendingRow()).toBeUndefined();

		const tags = await readArchiveTags(python, published());
		expect(JSON.parse(tags.block ?? "{}")).toMatchObject({
			schema_version: 1,
			kind: "series",
			video_id: VIDEO,
			channel_id: SHOW,
			channel_name: "Hallo Niedersachsen",
			published: "2026-12-16T18:30:00Z",
			video_url: PAGE,
			language: "de",
			variant: "standard",
			season: null,
			episode: null,
			available_until: "2028-12-16T18:30:00Z",
		});
		expect(tags).toMatchObject({ title: TITLE, artist: "Hallo Niedersachsen", day: "2026-12-16T18:30:00Z" });
		expect(tags.description).toContain("Margot Kleinberger");
		expect(await stored()).toEqual([expected]);

		const nfo = published().replace(/\.mp4$/, ".nfo");
		unlinkSync(nfo);
		const repair = maintenanceDeps(database, python, samples, { storage });
		expect(await rescanFilesystem(repair.deps, true)).toBe("All files indexed.");
		expect(readFileSync(nfo, "utf8")).toContain(VIDEO);
		unlinkSync(nfo);
		// A rescan of the media folder into an empty index restores the same episode under its show, without yt-dlp.
		for (const table of ["subtitle_fragment", "video", "channel", "download", "runtime_queue_entry"]) {
			await database.rows(sql.raw(`DELETE FROM ${table}`));
		}
		const rescan = maintenanceDeps(database, python, samples, { storage });
		await rescanFilesystem(rescan.deps, true);
		expect(rescan.calls).toEqual([]);
		expect(readFileSync(nfo, "utf8")).toContain(VIDEO);
		expect(await database.rows(sql`SELECT show_folder FROM channel`)).toEqual([{ show_folder: "Hallo Niedersachsen" }]);
		expect(await stored()).toEqual([expected]);
		const restored = () => database.rows(sql`SELECT kind FROM channel WHERE id = ${SHOW}`);
		expect(await restored()).toEqual([{ kind: "series" }]);

		const { kind: _, ...legacy } = JSON.parse(tags.block ?? "{}");
		await database.rows(sql`DELETE FROM video`);
		await database.rows(sql`DELETE FROM channel`);
		await writeArchiveTags(python, published(), {
			title: TITLE,
			channelName: "Hallo Niedersachsen",
			description: null,
			published: null,
			block: { ...legacy, channel_kind: "broadcaster" },
			cover: null,
		});
		mkdirSync(join(storage.mediaDir, "films"));
		mkdirSync(join(storage.mediaDir, "films", SHOW));
		renameSync(published(), join(storage.mediaDir, "films", SHOW, `${VIDEO}.mp4`));
		await rescanFilesystem(rescan.deps, true);
		expect(await restored()).toEqual([{ kind: "films" }]);
		expect(await database.rows(sql`SELECT media_url FROM video`)).toEqual([
			{ media_url: `films/${SHOW}/${VIDEO}.mp4` },
		]);
	});

	it("keeps the queued broadcast time and description when the page no longer says them", async () => {
		const { deps, queue } = setup(serve());
		await queue();
		const api = serve({ [itemUrl(NDR)]: editedItem(NDR, { broadcastedOn: null, synopsis: null }) });
		expect(await createDownloader({ ...deps, catalog: api.catalog }, task()).runQueue()).toEqual([1, 0]);
		// yt-dlp said 1797447388, ARD's media metadata, which the archive never takes.
		expect(await stored()).toEqual([expected]);
	});

	it("never publishes a file whose identity check failed, also when a retry finds it", async () => {
		const api = serve();
		const wrong = { ...DESCRIBED, id: "11606183" };
		const { deps, downloads, queue } = setup(api, [{ info: wrong, media: other }, {}]);
		await queue();
		expect(await createDownloader(deps, task()).runQueue()).toEqual([0, 1]);
		expect((await pendingRow())?.metadata.message).toBe("Could not prepare MP4 archive metadata");
		expect(existsSync(join(storage.cacheDir, "download", `${VIDEO}.mp4`))).toBe(false);
		expect(await createDownloader(deps, task(1)).runQueue()).toEqual([1, 0]);
		expect(downloads).toHaveLength(2);
		// The published file holds the second attempt's bytes, not the rejected ones (whose tags would change too).
		const tags = await readArchiveTags(python, published());
		expect(JSON.parse(tags.block ?? "{}")).toMatchObject({ video_id: VIDEO });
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
		// Ended at a time years after this was written, which only the catalog's clock has passed.
		const later = Date.UTC(2030, 0, 1);
		const api = serve({ [itemUrl(NDR)]: editedItem(NDR, { availableTo: "2029-06-01T00:00:00Z" }) }, later);
		expect(await createDownloader({ ...deps, catalog: api.catalog }, task()).runQueue()).toEqual([0, 0]);
		expect(downloads).toEqual([]);
		expect((await pendingRow())?.metadata).toMatchObject({ failure_reason: "expired" });
	});

	it("records the source's reason for a refused episode and keeps it out of job and daily retries", async () => {
		const { deps, downloads, queue } = setup(serve());
		await queue();
		const api = serve({ [itemUrl(NDR)]: editedItem(NDR, { availableTo: "2026-12-19T23:59:00Z" }) });
		// No RetryJob: a refusal is no failure of the run.
		expect(await createDownloader({ ...deps, catalog: api.catalog }, task()).runQueue()).toEqual([0, 0]);
		expect(downloads).toEqual([]);
		const row = await pendingRow();
		expect(row?.status).toBe("pending");
		expect(row?.metadata).toMatchObject({
			message: "ARD Mediathek offered this episode until 2026-12-19 23:59 UTC: it has left the Mediathek.",
			failure_reason: "expired",
		});
		expect(row?.metadata).not.toHaveProperty("retry_task_id");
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

	it("reads every refused stream of an episode offered only in Germany as geo-blocked", async () => {
		const api = serve({ [itemUrl(NDR)]: editedItem(NDR, { geoblocked: true }) });
		const refused = { ...failure(NO_FORMAT), ...failed(NO_FORMAT, [403, 403]) };
		const { deps, downloads, queue } = setup(api, [{ failure: refused }]);
		await queue();
		expect(await createDownloader(deps, task()).runQueue()).toEqual([0, 0]);
		expect(downloads).toHaveLength(1);
		expect((await pendingRow())?.metadata).toMatchObject({
			message: "ARD Mediathek offers this episode only in Germany and refused the download from here.",
			failure_reason: "geo_blocked",
		});
	});

	it("retries an episode offered only in Germany whose API request was refused", async () => {
		const api = serve({ [itemUrl(NDR)]: editedItem(NDR, { geoblocked: true }) });
		const { deps, queue } = setup(api, [{ failure: failure(API_FORBIDDEN) }]);
		await queue();
		expect(await createDownloader(deps, task()).runQueue()).toEqual([0, 1]);
		const row = await pendingRow();
		expect(row?.metadata).toMatchObject({ message: API_FORBIDDEN, retry_task_id: "task-1" });
		expect(row?.metadata).not.toHaveProperty("failure_reason");
	});

	it("leaves an age-restricted episode to the daily retry, which may meet it at night", async () => {
		const api = serve({ [itemUrl(NDR)]: editedItem(NDR, { blockedByFsk: true }) });
		const { deps, queue } = setup(api);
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
