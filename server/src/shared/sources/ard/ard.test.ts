import { readFileSync } from "node:fs";
import { mkdir, mkdtemp, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../../../app.ts";
import { insertAccount } from "../../../features/auth/accounts.ts";
import {
	buildChannel,
	type ChannelIndexDeps,
	indexDescribedChannel,
} from "../../../features/channels/index-channel.ts";
import { lastChannelVideos } from "../../../features/channels/remote.ts";
import { knownKind } from "../../../features/channels/stored-kind.ts";
import { downloadJobs } from "../../../features/downloads/jobs.ts";
import { createPendingList, type PendingDeps } from "../../../features/downloads/pending.ts";
import { claimRunVideos, runVideoCounts } from "../../../features/downloads/runs.ts";
import { saveDownload } from "../../../features/downloads/service.ts";
import { videoThumbs } from "../../../features/downloads/thumbnails.ts";
import { cleanUpThumbnails } from "../../../features/maintenance/thumbnails.ts";
import { changeChannelSubscribe, SubscriptionRefusedError } from "../../../features/subscriptions/channel-state.ts";
import { subscriptionHandler } from "../../../features/subscriptions/subscribe.ts";
import { indexVideo } from "../../../features/videos/index.ts";
import { changeWatched } from "../../../features/videos/service.ts";
import type { Database } from "../../db/client.ts";
import { createMigratedPgliteDatabase } from "../../db/pglite.ts";
import { download } from "../../db/schema/index.ts";
import { type ResolveKind, UrlParseError } from "../../lib/url-parser.ts";
import type { Authenticate } from "../../middleware/auth.ts";
import { createStorage, type Storage } from "../../storage/index.ts";
import { watchVideoId } from "../../ytdlp/errors.ts";
import { DOWNLOAD_SETTINGS_DEFAULTS } from "../../ytdlp/index.ts";
import { replayedYtDlp } from "../../ytdlp/testing/harness.ts";
import {
	ard,
	CatalogError,
	isChannelId,
	isVideoId,
	parseLinks,
	resolveKindThrough,
	sourceOfId,
	videoUrl,
} from "../index.ts";
import { createArdCatalog } from "./catalog.ts";
import { API, createArdClient, type Fetch } from "./client.ts";

// ARD Mediathek against answers recorded from its API on 2026-12-19 (fixtures/answers.json, trimmed to the fields
// read): the four links of the issue, a second one-off film of WDR and an unknown ID. Faulty answers are the
// recorded ones edited; the show with an original-with-subtitles and a sign-language variant is constructed in the
// recorded shapes, as no recorded show has both. Nothing here calls the network.

const RESCHKE_ID = "Y3JpZDovL2Rhc2Vyc3RlLm5kci5kZS80ODY3";
const SMILLA_ID = "Y3JpZDovL2Rhc2Vyc3RlLmRlL3NtaWxsYXMtZ2VzcHVlci1mdWVyLXNjaG5lZQ";
const RABIAT_EPISODE =
	"Y3JpZDovL3JhZGlvYnJlbWVuLmRlL2RkOTBkYzk5LTM0NDItNGIyNi05YTFjLTc5MGE4ZDg1ZWU3Zi9lcGlzb2RlL3VybjphcmQ6c2hvdzplMWM3NTc0YjYwZDVjODA0";
const RABIAT_SHOW = "Y3JpZDovL3JhZGlvYnJlbWVuLmRlLzk0ZjM5NjhmLTk0N2YtNGMzMS1iOGE4LWNiZGQzMzBjMGFjMQ";
const HELLS_ID = "Y3JpZDovL3dkci5kZS9CZWl0cmFnLXNvcGhvcmEtN2ZhZDJhYTctNDE3Mi00N2E3LWI2OGEtZDZjMDExOGFhZjcy";
const HELLS_SHOW = "Y3JpZDovL3dkci5kZS9laW56ZWxzdHVlY2tlZnVlcmRva3VzL3BvY19pbXBvcnRfNDAwNTMzODQwNw";
const PEPTIDE_ID = "Y3JpZDovL3dkci5kZS9CZWl0cmFnLXNvcGhvcmEtNTRkYTI0MzYtYzZmZC00ZGMzLWJmNDItMDdiYjc0ZGQ3ZGM5";
const SMILLA_AD_1 =
	"Y3JpZDovL2FyZC5kZS9wbGFuQVJEX2Y5MTJhZTA2LWIyNDgtNDlmYS04ODNkLWRhMWVjNjM2YzNkZV9nYW56ZVNlbmR1bmcvYXVkaW9kZXNrcmlwdGlvbg";
const UNKNOWN_ID = "Y3JpZDovL2V4YW1wbGUuY29tL25vLXN1Y2gtaXRlbQ";
// "organization_WDR", and "organization_" without a name.
const WDR = "ard.b3JnYW5pemF0aW9uX1dEUg";
const NAMELESS_BROADCASTER = "b3JnYW5pemF0aW9uXw";
const YT_CHANNEL = `UC${"a".repeat(22)}`;
const YT_OTHER = `UC${"b".repeat(22)}`;

const WEB = "https://www.ardmediathek.de";
const RESCHKE = `${WEB}/sendung/reschke-fernsehen/${RESCHKE_ID}`;
const SMILLA = `${WEB}/serie/smillas-gespuer-fuer-schnee-oder-thriller-serie/staffel-1/${SMILLA_ID}/1`;
const SMILLA_SEASON = `${WEB}/serie/smillas-gespuer-fuer-schnee/staffel-1`;
const SMILLA_OV = `${SMILLA_SEASON}-originalversion/${SMILLA_ID}/1/OV`;
const SMILLA_AD = `${SMILLA_SEASON}-mit-audiodeskription/${SMILLA_ID}/1/AD`;
const RABIAT = `${WEB}/video/rabiat-by-y-kollektiv/geld-macht-glueck/ard/${RABIAT_EPISODE}`;
const HELLS = `${WEB}/video/geheime-verbindungen-hells-angels-afd-und-neonazis/hells-angels-afd-und-neonazis/wdr/${HELLS_ID}`;
const PEPTIDE = `${WEB}/video/${PEPTIDE_ID}`;

const SIZES = { channel_size: 50, live_channel_size: 50, shorts_channel_size: 50 };
type Answer = { status: number; body: unknown };
const answers: Record<string, Answer> = JSON.parse(
	readFileSync(join(import.meta.dirname, "fixtures", "answers.json"), "utf8"),
);
// The recorded bytes of an image, which the thumbnail tests serve for every artwork URL.
const IMAGE = new Uint8Array(
	readFileSync(
		join(import.meta.dirname, "..", "..", "..", "..", "..", "frontend", "public", "img", "default-video-thumb.jpg"),
	),
);

const groupingUrl = (id: string) => `${API}/pages/ard/grouping/${id}?seasoned=true&embedded=true`;
const itemUrl = (id: string) => `${API}/pages/ard/item/${id}?embedded=true&mcV6=true`;
const listingUrls = (id: string) => Object.keys(answers).filter((url) => url.includes(`/widgets/ard/asset/${id}?`));
const RESCHKE_LISTING = listingUrls(RESCHKE_ID).find((url) => url.includes("pageSize=48")) as string;

/** A recorded answer with its body changed, for the faulty answers ARD could send. */
function edited(url: string, change: (body: Record<string, unknown>) => unknown): () => Response {
	const body = structuredClone(answers[url]?.body) as Record<string, unknown>;
	if (!body) throw new Error(`no recorded answer to edit for ${url}`);
	return () => Response.json(change(body));
}

/** The episode page of a recorded item answer. */
function player(body: Record<string, unknown>): Record<string, unknown> {
	return (body.widgets as Record<string, unknown>[])[0] as Record<string, unknown>;
}

type Routes = Record<string, () => Response>;

/** The recorded API: every request is logged, one without a recording fails the test. */
function recorded(overrides: Routes = {}): Fetch & { calls: string[] } {
	const calls: string[] = [];
	const fetch = async (url: string) => {
		calls.push(url);
		const override = overrides[url];
		if (override) return override();
		const answer = answers[url];
		if (!answer) throw new Error(`no recorded ARD answer for ${url}`);
		return new Response(answer.body === null ? "" : JSON.stringify(answer.body), { status: answer.status });
	};
	return Object.assign(fetch, { calls });
}

// The ARD flows must not reach yt-dlp at all: it names episodes by different IDs.
const noYtDlp = {
	extractInfo: async (url: string): Promise<never> => {
		throw new Error(`yt-dlp asked for ${url}`);
	},
	listEntries: async (url: string): Promise<never> => {
		throw new Error(`yt-dlp asked for ${url}`);
	},
};

const noLookup = async (): Promise<string> => {
	throw new UrlParseError("no handle lookups here");
};

const never = (what: string) => async (): Promise<never> => {
	throw new Error(`${what} must not happen`);
};

const ard_ = (id: string) => `ard.${id}`;
const b64 = (text: string) => btoa(text).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");

async function exists(path: string): Promise<boolean> {
	return Boolean(await stat(path).catch(() => null));
}

async function files(root: string): Promise<string[]> {
	const found = await readdir(root, { recursive: true, withFileTypes: true }).catch(() => []);
	return found.filter((entry) => entry.isFile()).map((entry) => entry.name);
}

describe("ARD Mediathek links", () => {
	it("reads the season and variant from ARD season links", async () => {
		const show = { type: "channel", url: ard_(SMILLA_ID), vid_type: "videos", season: 1 };
		const subtitled = `${SMILLA_SEASON}-mit-untertiteln/${SMILLA_ID}/1/OmU`;
		expect(await parseLinks(`${SMILLA_OV} ${SMILLA_AD} ${subtitled}`, noLookup)).toEqual([
			{ ...show, variants: ["original_version"] },
			{ ...show, variants: ["audio_description"] },
			{ ...show, variants: ["original_with_subtitles"] },
		]);
	});

	it("refuses conflicting or unknown season variants and mismatched season numbers", async () => {
		for (const link of [
			SMILLA_OV.replace("/OV", "/AD"),
			SMILLA_AD.replace("/AD", "/OV"),
			SMILLA_OV.replace("/1/OV", "/2/OV"),
			SMILLA_OV.replace("/OV", ""),
		]) {
			await expect(parseLinks(link, noLookup)).rejects.toThrow(UrlParseError);
		}
		await expect(parseLinks(SMILLA_OV.replace("/OV", "/XYZ"), noLookup)).rejects.toThrow("unknown ARD variant: XYZ");
	});

	it("recognises show, season and episode links and names the base64 ID", async () => {
		expect(await parseLinks(`${RESCHKE} ${SMILLA} ${RABIAT} ${HELLS}`, noLookup)).toEqual([
			{ type: "channel", url: ard_(RESCHKE_ID), vid_type: "videos" },
			{ type: "channel", url: ard_(SMILLA_ID), vid_type: "videos", season: 1 },
			{ type: "video", url: ard_(RABIAT_EPISODE), vid_type: "videos" },
			{ type: "video", url: ard_(HELLS_ID), vid_type: "videos" },
		]);
		expect(
			await parseLinks(
				`${PEPTIDE} http://ardmediathek.de/ard/sendung/${RESCHKE_ID}/ ${WEB}/sendung/${SMILLA_ID}`,
				noLookup,
			),
		).toEqual([
			{ type: "video", url: ard_(PEPTIDE_ID), vid_type: "videos" },
			{ type: "channel", url: ard_(RESCHKE_ID), vid_type: "videos" },
			{ type: "channel", url: ard_(SMILLA_ID), vid_type: "videos" },
		]);
		// A stored ID: a broadcaster is a channel, any other ID an episode unless the caller knows better.
		expect(await parseLinks(`${WDR} ${ard_(HELLS_ID)}`, noLookup)).toEqual([
			{ type: "channel", url: WDR, vid_type: "videos" },
			{ type: "video", url: ard_(HELLS_ID), vid_type: "videos" },
		]);
		expect(await parseLinks(ard_(RESCHKE_ID), noLookup, async () => "channel")).toEqual([
			{ type: "channel", url: ard_(RESCHKE_ID), vid_type: "videos" },
		]);
	});

	it("stores IDs with the source's prefix and reads them back from page links", () => {
		const id = ard_(HELLS_ID);
		expect(sourceOfId(id)).toBe(ard);
		expect(isVideoId(id) && isChannelId(WDR)).toBe(true);
		expect(videoUrl(id)).toBe(`${WEB}/video/${HELLS_ID}`);
		expect(watchVideoId(videoUrl(id))).toBe(id);
		expect(watchVideoId(HELLS)).toBe(id);
		expect(ard.videoIdOfUrl(RESCHKE)).toBeNull();
		// A native ID shaped like a YouTube video ID is still an ARD one.
		expect(ard.videoIdOfUrl(`${WEB}/video/jNQXAC9IVRw`)).toBe("ard.jNQXAC9IVRw");
	});

	it("takes only the supported link shapes and refuses everything else with a reason", async () => {
		const refusedLink = (link: string) =>
			expect(parseLinks(link, noLookup)).rejects.toThrow(`not an ARD Mediathek show, season or episode link: ${link}`);
		await refusedLink(`${WEB}/tv-programm`);
		// Extra or missing segments never make another segment the ID.
		await refusedLink(`${WEB}/video/a/b/c/${HELLS_ID}/extra`);
		await refusedLink(`${WEB}/video/a/${HELLS_ID}`);
		await refusedLink(`${WEB}/sendung/a/b/${RESCHKE_ID}`);
		await refusedLink(`${WEB}/serie/x/staffel-1/${SMILLA_ID}/2`);
		await refusedLink(`${WEB}/serie/x/${SMILLA_ID}`);
		await refusedLink(`${WEB}/player/${HELLS_ID}`);
		await refusedLink(`${WEB}/video/a/b/c/not%20an%20id`);
		await refusedLink(`ftp://www.ardmediathek.de/video/${HELLS_ID}`);
		await refusedLink(`javascript://www.ardmediathek.de/video/${HELLS_ID}`);
		expect(ard.videoIdOfUrl(`${WEB}/video/a/b/c/${HELLS_ID}/extra`)).toBeNull();
		await expect(parseLinks(`${WEB}/video/${"A".repeat(197)}`, noLookup)).rejects.toThrow(
			"is longer than 196 characters",
		);
	});

	it("refuses broadcaster IDs where a show or episode belongs, and invalid ones anywhere", async () => {
		await expect(parseLinks(`${WEB}/sendung/x/${NAMELESS_BROADCASTER}`, noLookup)).rejects.toThrow(
			`${NAMELESS_BROADCASTER} names an ARD broadcaster, not a show or episode`,
		);
		await expect(parseLinks(`${WEB}/sendung/x/b3JnYW5pemF0aW9uX1dEUg`, noLookup)).rejects.toThrow(
			"names an ARD broadcaster",
		);
		await expect(parseLinks(ard_(NAMELESS_BROADCASTER), noLookup)).rejects.toThrow(
			`not a valid ARD broadcaster ID: ${ard_(NAMELESS_BROADCASTER)}`,
		);
	});

	it("refuses unknown prefixes and IDs of another source in a YouTube link", async () => {
		await expect(parseLinks("other.jNQXAC9IVRw", noLookup)).rejects.toThrow(
			new UrlParseError('no source stores IDs starting with "other.": other.jNQXAC9IVRw'),
		);
		await expect(parseLinks("https://youtu.be/other.12345", noLookup)).rejects.toThrow("not a youtube ID: other.12345");
		await expect(parseLinks("https://www.youtube.com/watch?v=ard.1234567", noLookup)).rejects.toThrow(
			"not a youtube ID: ard.1234567",
		);
		// YouTube words keep their parse: IDs, links, playlists and handles with dots.
		const playlist = `PL${"p".repeat(32)}`;
		const resolve = async (url: string) => {
			expect(url).toBe("https://www.youtube.com/@some.handle");
			return YT_CHANNEL;
		};
		expect(
			await parseLinks(
				`jNQXAC9IVRw https://youtu.be/jNQXAC9IVRw https://www.youtube.com/watch?v=jNQXAC9IVRw https://www.youtube.com/playlist?list=${playlist} https://www.youtube.com/channel/${YT_CHANNEL}/streams @some.handle`,
				resolve,
			),
		).toEqual([
			{ type: "video", url: "jNQXAC9IVRw", vid_type: "unknown" },
			{ type: "video", url: "jNQXAC9IVRw", vid_type: "unknown" },
			{ type: "video", url: "jNQXAC9IVRw", vid_type: "unknown" },
			{ type: "playlist", url: playlist, vid_type: "unknown" },
			{ type: "channel", url: YT_CHANNEL, vid_type: "streams" },
			{ type: "channel", url: YT_CHANNEL, vid_type: "unknown" },
		]);
	});
});

/** A listing answer of totalElements episodes served pageSize at a time, whatever page size was asked for. */
function pagedListing(
	total: number,
	pageSize: number,
	change: (page: number, body: { teasers: unknown[]; pagination: Record<string, number> }) => unknown = (_, body) =>
		body,
): Fetch & { calls: string[] } {
	const calls: string[] = [];
	const fetch = async (url: string) => {
		calls.push(url);
		const page = Number(new URL(url).searchParams.get("pageNumber"));
		const first = page * pageSize;
		const teasers = Array.from({ length: Math.max(0, Math.min(pageSize, total - first)) }, (_, index) => ({
			id: b64(`crid://example.com/episode-${first + index}`),
			longTitle: `Episode ${first + index}`,
			coreAssetType: "EPISODE",
		}));
		return Response.json(change(page, { teasers, pagination: { pageNumber: page, pageSize, totalElements: total } }));
	};
	return Object.assign(fetch, { calls });
}

describe("ARD Mediathek API client", () => {
	const query = new URLSearchParams("embedded=true&seasoned=false");

	it("follows a listing's pages to the end", async () => {
		const fetch = recorded();
		const catalog = createArdCatalog(createArdClient({ fetch, pageSize: 10 }));
		const listing = await catalog.listing(ard_(RESCHKE_ID));
		expect(listing.videos).toHaveLength(22);
		expect(new Set(listing.videos.map((video) => video.id)).size).toBe(22);
		expect(
			fetch.calls.filter((url) => url.includes("/widgets/")).map((url) => new URL(url).searchParams.get("pageNumber")),
		).toEqual(["0", "1", "2"]);
	});

	it("reads at the page size the service serves, which may be smaller than asked", async () => {
		const fetch = pagedListing(3, 1);
		const teasers = await createArdClient({ fetch }).listing("show", query);
		expect(teasers.map((teaser) => teaser.longTitle)).toEqual(["Episode 0", "Episode 1", "Episode 2"]);
		expect(fetch.calls.map((url) => new URL(url).searchParams.get("pageSize"))).toEqual(["48", "1", "1"]);
		expect(await createArdClient({ fetch: pagedListing(0, 48) }).listing("show", query)).toEqual([]);
	});

	it("fails when the pages do not add up to the listing they count", async () => {
		const listing = (fetch: Fetch) => createArdClient({ fetch, pageSize: 2 }).listing("show", query);
		const what = "ARD Mediathek sent";
		// A page repeated, a total that changes, a short or empty page before the end, a page answered for another.
		await expect(listing(pagedListing(4, 2, (page, body) => (page === 1 ? pagedFirst(body) : body)))).rejects.toThrow(
			`${what} episode ${b64("crid://example.com/episode-0")} twice for the episodes of show show`,
		);
		await expect(
			listing(
				pagedListing(4, 2, (page, body) => ({ ...body, pagination: { ...body.pagination, totalElements: 4 + page } })),
			),
		).rejects.toThrow(`${what} pages that do not belong to one listing`);
		await expect(
			listing(pagedListing(5, 2, (page, body) => (page === 1 ? { ...body, teasers: body.teasers.slice(1) } : body))),
		).rejects.toThrow(`${what} 3 of the 5 episodes it counts`);
		await expect(
			listing(pagedListing(5, 2, (page, body) => (page === 1 ? { ...body, teasers: [] } : body))),
		).rejects.toThrow(`${what} 2 of the 5 episodes it counts`);
		await expect(
			listing(pagedListing(4, 2, (_, body) => ({ ...body, pagination: { ...body.pagination, pageNumber: 0 } }))),
		).rejects.toThrow(`${what} page 0 instead of 1`);
		await expect(
			listing(pagedListing(4, 2, (_, body) => ({ ...body, pagination: { ...body.pagination, pageSize: -1 } }))),
		).rejects.toThrow(`${what} an unexpected answer`);
		// Bounds of their own, whatever the service counts.
		await expect(createArdClient({ fetch: pagedListing(150, 1) }).listing("show", query)).rejects.toThrow(
			`${what} more than 100 pages`,
		);
		await expect(createArdClient({ fetch: pagedListing(2001, 48) }).listing("show", query)).rejects.toThrow(
			`${what} more than 2000 episodes`,
		);
	});

	it("fails with a readable reason", async () => {
		const unknown = createArdCatalog(createArdClient({ fetch: recorded() }));
		await expect(unknown.video(ard_(UNKNOWN_ID))).rejects.toThrow(
			new CatalogError(`ARD Mediathek has no episode ${UNKNOWN_ID}`, "unavailable"),
		);
		await expect(unknown.listing(ard_(UNKNOWN_ID))).rejects.toThrow(`ARD Mediathek has no show ${UNKNOWN_ID}`);
		const failing = (response: () => Response) =>
			createArdCatalog(createArdClient({ fetch: recorded({ [itemUrl(HELLS_ID)]: response }) })).video(ard_(HELLS_ID));
		await expect(failing(() => new Response("", { status: 503 }))).rejects.toThrow(
			`ARD Mediathek answered HTTP 503 for episode ${HELLS_ID}`,
		);
		await expect(failing(() => Response.json({ widgets: [{ id: HELLS_ID }] }))).rejects.toThrow(
			`ARD Mediathek sent an unexpected answer for episode ${HELLS_ID}`,
		);
		await expect(failing(() => new Response("<html>"))).rejects.toThrow(
			`ARD Mediathek sent no JSON for episode ${HELLS_ID}`,
		);
		const offline = createArdCatalog(
			createArdClient({
				fetch: async () => {
					throw new TypeError("fetch failed");
				},
			}),
		);
		await expect(offline.video(ard_(HELLS_ID))).rejects.toThrow(
			`ARD Mediathek could not be reached for episode ${HELLS_ID}`,
		);
	});

	it("stays on its origin, reads a bounded answer and times out while the body is still arriving", async () => {
		const asked: string[] = [];
		const client = (answer: (url: string, init: RequestInit) => Response) =>
			createArdClient({
				fetch: async (url, init) => {
					asked.push(url);
					return answer(url, init);
				},
				limits: { maxBytes: 256 * 1024, timeoutMs: 50 },
			});
		const elsewhere = () => new Response(null, { status: 302, headers: { location: "https://example.com/item" } });
		await expect(client(elsewhere).item(HELLS_ID)).rejects.toThrow(
			`ARD Mediathek sent the request for episode ${HELLS_ID} to another site`,
		);
		expect(asked).toEqual([itemUrl(HELLS_ID)]);
		// A redirect that stays on the API is followed.
		asked.length = 0;
		const moved = `${API}/moved`;
		const recordedItem = answers[itemUrl(HELLS_ID)]?.body;
		const staying = (url: string) =>
			url === moved ? Response.json(recordedItem) : new Response(null, { status: 301, headers: { location: moved } });
		expect((await client(staying).item(HELLS_ID)).id).toBe(HELLS_ID);
		expect(asked).toEqual([itemUrl(HELLS_ID), moved]);
		const large = "x".repeat(300 * 1024);
		await expect(
			client(() => new Response(large, { headers: { "content-length": String(large.length) } })).item(HELLS_ID),
		).rejects.toThrow(`ARD Mediathek sent an answer too large to read for episode ${HELLS_ID}`);
		// Without a length the bound holds while reading.
		const unannounced = () =>
			new Response(
				new ReadableStream({
					pull(controller) {
						controller.enqueue(new TextEncoder().encode(large.slice(0, 64 * 1024)));
					},
				}),
			);
		await expect(client(unannounced).item(HELLS_ID)).rejects.toThrow("an answer too large to read");
		// Headers arrived, the body never ends: a transport failure, not an answer without JSON.
		const stalled = (_: string, init: RequestInit) =>
			new Response(
				new ReadableStream({
					start(controller) {
						controller.enqueue(new TextEncoder().encode("{"));
						init.signal?.addEventListener("abort", () => controller.error(init.signal?.reason));
					},
				}),
			);
		await expect(client(stalled).item(HELLS_ID)).rejects.toThrow(
			new CatalogError(`ARD Mediathek did not answer in time for episode ${HELLS_ID}`, "network"),
		);
	});
});

/** Page 1 answered with page 0's first teaser again. */
function pagedFirst(body: { teasers: unknown[]; pagination: Record<string, number> }) {
	return {
		...body,
		teasers: [
			{ id: b64("crid://example.com/episode-0"), longTitle: "Episode 0", coreAssetType: "EPISODE" },
			...body.teasers.slice(1),
		],
	};
}

describe("indexing ARD links", () => {
	let database: Database;
	let root: string;
	let storage: Storage;
	let fetch: ReturnType<typeof recorded>;
	let imageRequests: string[];

	beforeAll(async () => {
		database = await createMigratedPgliteDatabase();
	});
	afterAll(async () => {
		await database.close();
	});
	beforeEach(async () => {
		for (const table of ["task_run_video", "task_run", "download", "video", "channel", "runtime_queue_entry"]) {
			await database.rows(sql.raw(`DELETE FROM ${table}`));
		}
		root = await mkdtemp(join(tmpdir(), "ard-index-"));
		storage = createStorage({ mediaDir: join(root, "media"), cacheDir: join(root, "cache") });
		fetch = recorded();
		imageRequests = [];
	});

	/** The pending list as the extract job builds it, its artwork written to a cache of its own. */
	function deps(): PendingDeps {
		const catalogs = createArdCatalog(createArdClient({ fetch }));
		const catalog = (id: string) => (sourceOfId(id) === ard ? catalogs : null);
		const thumbs = videoThumbs({
			storage,
			appDir: join(root, "no-placeholders"),
			tools: {},
			fetch: async (url) => {
				imageRequests.push(url);
				return new Response(IMAGE);
			},
			sleep: async () => {},
		});
		const channelDeps: ChannelIndexDeps = {
			database,
			ytdlp: noYtDlp,
			sizes: async () => SIZES,
			channelArt: (channelId, urls) => thumbs.channelArt(channelId, urls),
			catalog,
		};
		return {
			database,
			ytdlp: noYtDlp,
			settings: async () => ({ sleepInterval: null, sizes: SIZES }),
			videoThumb: (videoId, url) => thumbs.download(videoId, url),
			channel: async (channelId) => (await buildChannel(channelDeps, channelId)).data,
			playlist: async () => null,
			isShorts: async () => false,
			timeZone: "Europe/Berlin",
			catalog,
			describedChannel: (data) => indexDescribedChannel(channelDeps, data),
		};
	}

	async function add(
		links: string,
		options: { flat?: boolean; autoStart?: boolean; resolveKind?: ResolveKind } = {},
	): Promise<number> {
		const parsed = await parseLinks(links, noLookup, options.resolveKind);
		return createPendingList(deps(), options).parseUrlList(parsed);
	}

	type Row = { id: string; source: string; channel_id: string; title: string; metadata: Record<string, unknown> };
	async function queued(): Promise<Row[]> {
		return (await database.rows(sql`
			SELECT id, source, channel_id, title, metadata FROM download ORDER BY id
		`)) as Row[];
	}
	async function channels() {
		return database.rows(sql`SELECT id, kind, source, name, description, metadata FROM channel ORDER BY name`);
	}
	const thumbPath = (videoId: string) => storage.cachePath({ kind: "video-thumb", videoId });
	const cached = () => files(storage.cacheDir);

	/** Nothing of a failed import is left: no rows, no channels, no artwork. */
	async function storedNothing(): Promise<void> {
		expect(await queued()).toEqual([]);
		expect(await channels()).toEqual([]);
		expect(await cached()).toEqual([]);
	}

	it("makes the Reschke show a series with all its listed episodes and their artwork", async () => {
		expect(await add(RESCHKE)).toBe(22);
		const [show, ...others] = await channels();
		expect(others).toEqual([]);
		expect(show).toMatchObject({
			id: ard_(RESCHKE_ID),
			source: "ard",
			name: "Reschke Fernsehen",
			kind: "series",
			metadata: {
				channel_show_type: "INFINITE_SERIES",
				channel_publisher: { id: "b3JnYW5pemF0aW9uX05EUg", name: "NDR", partner: "ndr" },
				channel_tabs: ["videos"],
			},
		});
		expect(String(show?.description)).toMatch(/^Journalismus trifft Unterhaltung/);
		expect((show?.metadata as Record<string, unknown> | undefined)?.channel_thumb_url).toMatch(
			/^https:\/\/api\.ardmediathek\.de\/.*w=1920/,
		);
		const rows = await queued();
		expect(rows).toHaveLength(22);
		expect(new Set(rows.map((row) => [row.source, row.channel_id].join()))).toEqual(
			new Set([`ard,${ard_(RESCHKE_ID)}`]),
		);
		const newest = rows.find((row) => row.title === "Warum Tech Bros die Apokalypse beschwören");
		expect(newest?.metadata).toMatchObject({
			channel_name: "Reschke Fernsehen",
			channel_indexed: true,
			duration: "29m 27s",
			published: 1797544200,
			variant: "standard",
			season: null,
			episode: null,
			available_until: 1860586270,
		});
		expect(String(newest?.metadata.description)).not.toBe("");
		for (const row of rows) expect(await exists(thumbPath(row.id)), row.id).toBe(true);
		expect(
			await exists(storage.cachePath({ kind: "channel-art", channelId: ard_(RESCHKE_ID), artType: "thumb" })),
		).toBe(true);
		expect(fetch.calls.every((url) => url.startsWith(`${API}/`))).toBe(true);
		expect(imageRequests.every((url) => url.startsWith("https://api.ardmediathek.de/image-service/"))).toBe(true);
	});

	it("checks every episode against its page but fetches no episode artwork when adding flat", async () => {
		expect(await add(RESCHKE, { flat: true })).toBe(22);
		// A listing alone cannot say whose episode it is or which variant, so flat reads the pages as well.
		expect(fetch.calls.filter((url) => url.includes("/pages/ard/item/"))).toHaveLength(22);
		for (const row of await queued()) expect(await exists(thumbPath(row.id)), row.id).toBe(false);
	});

	async function extract(link: string) {
		const { ytdlp, driver } = replayedYtDlp();
		const job = downloadJobs({
			database,
			storage,
			ytdlp,
			appDir: root,
			cacheDir: join(root, "cache"),
			timeZone: "UTC",
			python: driver.python,
			tools: {},
			settings: async () => ({
				downloads: { ...DOWNLOAD_SETTINGS_DEFAULTS, sleep_interval: null },
				subscriptions: SIZES,
			}),
			enqueue: never("automatic download"),
		}).find(({ name }) => name === "extract_download");
		if (!job) throw new Error("Missing extract_download");
		vi.stubGlobal("fetch", (url: string, init: RequestInit & { signal: AbortSignal }) =>
			url.startsWith(API) ? fetch(url, init) : new Response(IMAGE),
		);
		try {
			return await job.run(
				{ youtube_ids: link },
				{
					name: job.name,
					taskId: "ard-season",
					retryCount: 0,
					progress: async () => {},
					checkpoint: async () => false,
				},
			);
		} finally {
			vi.unstubAllGlobals();
			await rm(driver.dir, { recursive: true, force: true });
		}
	}

	it("queues only the linked season and variant through extract_download", async () => {
		// Add a season 2 original to the recorded all-seasons listing and give it a matching episode page.
		const all = listingUrls(SMILLA_ID).find((url) => url.includes("seasoned=false")) as string;
		const body = answers[all]?.body as { teasers: { id: string; longTitle: string }[]; pagination: object };
		const original = body.teasers.find((item) => item.longTitle.endsWith("(OV)"));
		if (!original) throw new Error("Missing recorded original");
		const id = b64("crid://example.com/season-2/originalversion");
		const title = original.longTitle.replace("S01", "S02");
		const teasers = [...body.teasers, { ...original, id, longTitle: title }];
		fetch = recorded({
			[all]: () =>
				Response.json({ ...body, teasers, pagination: { ...body.pagination, totalElements: teasers.length } }),
			[itemUrl(id)]: edited(itemUrl(original.id), (page) => ({ ...page, widgets: [{ ...player(page), id, title }] })),
		});
		expect(await extract(SMILLA_OV)).toBe("added 6 videos to the queue");
		expect(
			(await queued()).map(({ metadata }) => [metadata.variant, metadata.season, metadata.episode]).sort(),
		).toEqual([1, 2, 3, 4, 5, 6].map((episode) => ["original_version", 1, episode]));
		expect(await extract(SMILLA_OV)).toBeNull();
		expect(await extract(`${WEB}/serie/smilla/staffel-2-originalversion/${SMILLA_ID}/2/OV`)).toBe(
			"added 1 video to the queue",
		);
		expect((await queued()).map((row) => row.id)).toContain(ard_(id));
	});

	it("reports a missing season variant through extract_download", async () => {
		await expect(extract(`${SMILLA_SEASON}-mit-untertiteln/${SMILLA_ID}/1/OmU`)).rejects.toThrow(
			`ARD Mediathek lists no original with subtitles of season 1 of Smillas Gespür für Schnee [${SMILLA_ID}]`,
		);
		expect(await queued()).toEqual([]);
	});

	it("queues the six Smilla episodes of season 1 with their variants for the season link, trailer left out", async () => {
		expect(await add(SMILLA)).toBe(18);
		const rows = await queued();
		const byVariant = (variant: string) =>
			rows
				.filter((row) => row.metadata.variant === variant)
				.map((row) => [row.metadata.season, row.metadata.episode])
				.sort();
		const season1 = [1, 2, 3, 4, 5, 6].map((episode) => [1, episode]);
		expect(byVariant("standard")).toEqual(season1);
		expect(byVariant("audio_description")).toEqual(season1);
		expect(byVariant("original_version")).toEqual(season1);
		expect(rows.some((row) => row.title.startsWith("Trailer"))).toBe(false);
		const standard = rows.find((row) => row.title === "Folge 1 (S01/E01)");
		expect(standard?.metadata.available_until).toBe(1804998600);
		expect(String(standard?.metadata.description)).toMatch(/^Fernsehserie Deutschland\/Schweden 2025/);
		expect((await channels()).map((row) => row.name)).toEqual(["Smillas Gespür für Schnee"]);
	});

	it("queues every season for a show link and refuses a season the show does not have", async () => {
		await expect(add(`${WEB}/serie/x/staffel-2/${SMILLA_ID}/2`, { flat: true })).rejects.toThrow(
			`ARD Mediathek lists no season 2 of show ${SMILLA_ID}`,
		);
		await storedNothing();
		// Smilla has one season, so the show is the season.
		expect(await add(`${WEB}/sendung/x/${SMILLA_ID}`, { flat: true })).toBe(18);
	});

	it("stores an episode once however it was reached, with the same owner and variant in either order", async () => {
		const direct = `${WEB}/video/x/y/ard/${SMILLA_AD_1}`;
		const expected = {
			channel_id: ard_(SMILLA_ID),
			metadata: expect.objectContaining({ variant: "audio_description", season: 1, episode: 1 }),
		};
		expect(await add(direct)).toBe(1);
		expect(await queued()).toMatchObject([expected]);
		expect(await add(SMILLA, { flat: true })).toBe(17);
		const first = (await queued()).find((row) => row.id === ard_(SMILLA_AD_1));
		expect(first).toMatchObject(expected);
		// The other order: the listing first, then the link.
		await database.rows(sql`DELETE FROM download`);
		await database.rows(sql`DELETE FROM runtime_queue_entry`);
		await database.rows(sql`DELETE FROM channel`);
		expect(await add(SMILLA, { flat: true })).toBe(18);
		expect(await add(direct)).toBe(0);
		expect((await queued()).find((row) => row.id === ard_(SMILLA_AD_1))).toMatchObject(expected);
		expect((await channels()).map((row) => row.id)).toEqual([ard_(SMILLA_ID)]);
	});

	it("resolves the Rabiat episode link to its show", async () => {
		expect(await add(RABIAT)).toBe(1);
		const [row] = await queued();
		expect(row).toMatchObject({ id: ard_(RABIAT_EPISODE), source: "ard", channel_id: ard_(RABIAT_SHOW) });
		expect(row?.metadata.channel_name).toBe("Rabiat by Y-Kollektiv");
		expect(await channels()).toMatchObject([
			{ id: ard_(RABIAT_SHOW), source: "ard", name: "Rabiat by Y-Kollektiv", kind: "series" },
		]);
	});

	it("files one-off films under their broadcaster, never under their own show", async () => {
		expect(await add(HELLS)).toBe(1);
		expect(await add(PEPTIDE)).toBe(1);
		const rows = await queued();
		expect(rows.map((row) => row.channel_id)).toEqual([WDR, WDR]);
		expect(rows.map((row) => row.metadata.channel_name)).toEqual(["WDR", "WDR"]);
		const stored = await channels();
		expect(stored).toMatchObject([
			{ id: WDR, source: "ard", name: "WDR", kind: "films", metadata: { channel_tabs: [] } },
		]);
		expect(stored).toHaveLength(1);
		expect(stored.some((row) => row.id === ard_(HELLS_SHOW) || String(row.name).startsWith("Geheime"))).toBe(false);
		expect((stored[0]?.metadata as Record<string, unknown> | undefined)?.channel_thumb_url).toMatch(
			/image-collections/,
		);
		// Its stored ID is a channel, which lists nothing of its own: adding it is refused, not an empty success.
		await expect(add(WDR)).rejects.toThrow("is an ARD broadcaster, which lists no episodes of its own");
		expect(await queued()).toHaveLength(2);
	});

	it("stores nothing for an unknown ID and says why", async () => {
		await expect(add(`${WEB}/video/${UNKNOWN_ID}`)).rejects.toThrow(`ARD Mediathek has no episode ${UNKNOWN_ID}`);
		await expect(add(`${WEB}/sendung/x/${UNKNOWN_ID}`)).rejects.toThrow(`ARD Mediathek has no show ${UNKNOWN_ID}`);
		await expect(add(ard_("b3JnYW5pemF0aW9uX1hZWg"))).rejects.toThrow("is an ARD broadcaster, which lists no episodes");
		await storedNothing();
	});

	it("fails on an incomplete answer instead of importing part of it", async () => {
		const failsWith = async (links: string, routes: Routes, message: string) => {
			fetch = recorded(routes);
			await expect(add(links)).rejects.toThrow(message);
			await storedNothing();
		};
		const unexpected = "ARD Mediathek sent an unexpected answer";
		await failsWith(
			RESCHKE,
			{ [groupingUrl(RESCHKE_ID)]: edited(groupingUrl(RESCHKE_ID), (b) => ({ id: b.id, title: b.title })) },
			unexpected,
		);
		await failsWith(
			RESCHKE,
			{ [groupingUrl(RESCHKE_ID)]: edited(groupingUrl(RESCHKE_ID), (b) => ({ ...b, widgets: [] })) },
			"names no listing of its episodes",
		);
		// One broken episode list among Smilla's usable ones: without its links, or linking another show's listing.
		type Widget = { links?: { self: { href: string } } };
		const smillaWidget = (change: (widget: Widget) => Widget) => ({
			[groupingUrl(SMILLA_ID)]: edited(groupingUrl(SMILLA_ID), (b) => ({
				...b,
				widgets: (b.widgets as Widget[]).map((widget) =>
					widget.links?.self.href.includes("withAudiodescription=true") ? change(widget) : widget,
				),
			})),
		});
		await failsWith(
			SMILLA,
			smillaWidget(({ links: _, ...rest }) => rest),
			"names an episode list without its listing",
		);
		await failsWith(
			SMILLA,
			smillaWidget((widget) => ({
				...widget,
				links: { self: { href: String(widget.links?.self.href).replace(SMILLA_ID, RESCHKE_ID) } },
			})),
			"names an episode list without its listing",
		);
		const teasers = (change: (teaser: Record<string, unknown>) => Record<string, unknown>) => ({
			[RESCHKE_LISTING]: edited(RESCHKE_LISTING, (b) => ({
				...b,
				teasers: (b.teasers as Record<string, unknown>[]).map((teaser, index) =>
					index === 3 ? change(teaser) : teaser,
				),
			})),
		});
		await failsWith(
			RESCHKE,
			teasers((t) => ({ ...t, id: "not an id" })),
			"named an ID that cannot be stored",
		);
		await failsWith(
			RESCHKE,
			teasers((t) => ({ ...t, id: "A".repeat(200) })),
			"is longer than 196 characters",
		);
		await failsWith(
			RESCHKE,
			teasers((t) => ({ ...t, longTitle: " ", mediumTitle: null, shortTitle: "" })),
			"lists an episode without a title",
		);
		await failsWith(
			RESCHKE,
			teasers((t) => ({ ...t, broadcastedOn: "2026-12-17T21:50:00" })),
			"sent the malformed time",
		);
		// Without show data an episode is not taken for a one-off film.
		const page = (change: (page: Record<string, unknown>) => Record<string, unknown>) => ({
			[itemUrl(HELLS_ID)]: edited(itemUrl(HELLS_ID), (b) => ({ widgets: [change(player(b))] })),
		});
		await failsWith(
			HELLS,
			page(({ show: _, ...rest }) => rest),
			unexpected,
		);
		await failsWith(
			HELLS,
			page((p) => ({ ...p, show: { ...(p.show as object), coreAssetType: null } })),
			unexpected,
		);
		await failsWith(
			HELLS,
			page((p) => ({ ...p, title: "" })),
			unexpected,
		);
		// A broadcaster-shaped show ID names a channel only for a one-off film.
		await failsWith(
			HELLS,
			page((p) => ({ ...p, show: { ...(p.show as object), id: WDR.slice(4), coreAssetType: "INFINITE_SERIES" } })),
			`names the broadcaster ${WDR.slice(4)} as its show`,
		);
	});

	it("takes an explicitly empty listing as an empty show", async () => {
		fetch = recorded({
			[RESCHKE_LISTING]: edited(RESCHKE_LISTING, (b) => ({
				teasers: [],
				pagination: { ...(b.pagination as object), totalElements: 0 },
			})),
		});
		expect(await add(RESCHKE)).toBe(0);
		expect(await queued()).toEqual([]);
	});

	it("refuses answers whose identities contradict each other", async () => {
		const failsWith = async (links: string, routes: Routes, message: string, flat = false) => {
			fetch = recorded(routes);
			await expect(add(links, { flat })).rejects.toThrow(message);
			await storedNothing();
		};
		// A lookup answered for another ID than it asked.
		await failsWith(
			RESCHKE,
			{ [groupingUrl(RESCHKE_ID)]: edited(groupingUrl(RESCHKE_ID), (b) => ({ ...b, id: SMILLA_ID })) },
			`ARD Mediathek sent show ${SMILLA_ID} for show ${RESCHKE_ID}`,
		);
		await failsWith(
			HELLS,
			{ [itemUrl(HELLS_ID)]: edited(itemUrl(HELLS_ID), (b) => ({ widgets: [{ ...player(b), id: PEPTIDE_ID }] })) },
			`ARD Mediathek sent episode ${PEPTIDE_ID} for episode ${HELLS_ID}`,
		);
		// A listing naming an episode of another show, and an episode whose page names another show than its listing.
		await failsWith(
			RESCHKE,
			{
				[RESCHKE_LISTING]: edited(RESCHKE_LISTING, (b) => ({
					...b,
					teasers: (b.teasers as Record<string, unknown>[]).map((t) => ({
						...t,
						show: { id: "crid://example.com/other" },
					})),
				})),
			},
			"lists an episode of show crid://example.com/other",
			true,
		);
		const reschke = await createArdCatalog(createArdClient({ fetch: recorded() })).listing(ard_(RESCHKE_ID));
		const episode = String(reschke.videos[0]?.id).slice(4);
		await failsWith(
			RESCHKE,
			{
				[itemUrl(episode)]: edited(itemUrl(episode), (b) => ({
					widgets: [{ ...player(b), show: { ...(player(b).show as object), id: SMILLA_ID } }],
				})),
			},
			`lists the episode under ${ard_(RESCHKE_ID)}, its page under ${ard_(SMILLA_ID)}`,
		);
	});

	it("leaves no artwork behind when one episode of a show fails", async () => {
		const reschke = await createArdCatalog(createArdClient({ fetch: recorded() })).listing(ard_(RESCHKE_ID));
		// The last episode read, after every other one was read in full.
		const last = String(reschke.videos.at(-1)?.id).slice(4);
		fetch = recorded({ [itemUrl(last)]: () => new Response("", { status: 503 }) });
		await expect(add(RESCHKE)).rejects.toThrow(`ARD Mediathek answered HTTP 503 for episode ${last}`);
		expect(fetch.calls.filter((url) => url.includes("/pages/ard/item/"))).toHaveLength(22);
		await storedNothing();
		expect(imageRequests).toEqual([]);
	});

	it.each([
		["show first", 23],
		["episode first", 23],
		["episode twice", 2],
	] as const)("counts repeated additions in one input (%s)", async (order, count) => {
		const listing = await createArdCatalog(createArdClient({ fetch: recorded() })).listing(ard_(RESCHKE_ID));
		const episode = `${WEB}/video/${listing.videos[0]?.id.slice(4)}`;
		const links = {
			"show first": `${RESCHKE} ${episode}`,
			"episode first": `${episode} ${RESCHKE}`,
			"episode twice": `${episode} ${episode}`,
		};
		expect(await add(links[order])).toBe(count);
		expect(await queued()).toHaveLength(count - 1);
	});

	it("refuses text the archive cannot store before it stores anything", async () => {
		const reschke = await createArdCatalog(createArdClient({ fetch: recorded() })).listing(ard_(RESCHKE_ID));
		const last = String(reschke.videos.at(-1)?.id).slice(4);
		for (const synopsis of ["Reschke\u0000", "Reschke \ud800"]) {
			fetch = recorded({
				[itemUrl(last)]: edited(itemUrl(last), (b) => ({ widgets: [{ ...player(b), synopsis }] })),
			});
			for (const link of [RESCHKE, `${WEB}/video/${last}`]) {
				await expect(add(link)).rejects.toThrow(`${ard_(last)}: its source sent text the archive cannot store`);
				await storedNothing();
				expect(imageRequests).toEqual([]);
			}
			const page = itemUrl(SMILLA_AD_1);
			fetch = recorded({ [page]: edited(page, (b) => ({ widgets: [{ ...player(b), synopsis }] })) });
			await expect(add(SMILLA)).rejects.toThrow(`${ard_(SMILLA_AD_1)}: its source sent text the archive cannot store`);
			await storedNothing();
			expect(imageRequests).toEqual([]);
		}
	});

	it("keeps listing values the episode page leaves out, its own nulls and refuses malformed times", async () => {
		const reschke = await createArdCatalog(createArdClient({ fetch: recorded() })).listing(ard_(RESCHKE_ID));
		const listed = reschke.videos[0] as (typeof reschke.videos)[number];
		const episode = listed.id.slice(4);
		const page = (change: (page: Record<string, unknown>) => Record<string, unknown>) =>
			createArdCatalog(
				createArdClient({
					fetch: recorded({ [itemUrl(episode)]: edited(itemUrl(episode), (b) => ({ widgets: [change(player(b))] })) }),
				}),
			).video(listed.id, listed);
		const silent = await page(({ broadcastedOn: _, availableTo: __, ...rest }) => rest);
		expect(silent.info.timestamp).toBe(listed.info.timestamp);
		expect(silent.metadata.available_until).toBe(listed.metadata.available_until);
		expect(listed.metadata.available_until).toEqual(expect.any(Number));
		const cleared = await page((p) => ({ ...p, availableTo: null, broadcastedOn: null }));
		expect(cleared.metadata.available_until).toBeNull();
		expect(cleared.info).not.toHaveProperty("timestamp");
		await expect(page((p) => ({ ...p, availableTo: "next week" }))).rejects.toThrow(
			`ARD Mediathek sent the malformed time "next week" for episode ${episode}`,
		);
		await expect(page((p) => ({ ...p, broadcastedOn: "2026-12-17 21:50:00" }))).rejects.toThrow(
			"sent the malformed time",
		);
		const zoned = await page((p) => ({ ...p, broadcastedOn: "2026-12-17T22:50:00+01:00" }));
		expect(zoned.info.timestamp).toBe(Date.UTC(2026, 11, 17, 21, 50) / 1000);
		// Impossible calendar values are refused rather than rolled over into the next month or day.
		for (const impossible of [
			"2026-02-30T12:00:00Z",
			"2027-02-29T12:00:00Z",
			"2026-12-17T24:00:00Z",
			"2026-13-01T12:00:00Z",
		]) {
			await expect(
				page((p) => ({ ...p, broadcastedOn: impossible })),
				impossible,
			).rejects.toThrow(`sent the malformed time "${impossible}"`);
		}
		const leapDay = await page((p) => ({ ...p, broadcastedOn: "2028-02-29T12:00:00Z" }));
		expect(leapDay.info.timestamp).toBe(Date.UTC(2028, 1, 29, 12) / 1000);
	});

	it("reads stored IDs that could name a show or an episode by what holds them, or by asking ARD", async () => {
		expect(await add(RESCHKE, { flat: true })).toBe(22);
		const [episode] = await queued();
		expect(await parseLinks(`${ard_(RESCHKE_ID)} ${episode?.id}`, noLookup, knownKind(database))).toMatchObject([
			{ type: "channel", url: ard_(RESCHKE_ID) },
			{ type: "video", url: episode?.id },
		]);
		// Unknown to the archive, the extract job asks ARD: an ID its episode endpoint does not know is a show.
		vi.stubGlobal(
			"fetch",
			recorded({
				[itemUrl(RABIAT_SHOW)]: () => new Response("", { status: 404 }),
				[itemUrl(UNKNOWN_ID)]: () => new Response("", { status: 404 }),
			}),
		);
		try {
			const resolveKind = resolveKindThrough(knownKind(database));
			expect(await parseLinks(`${ard_(RABIAT_SHOW)} ${ard_(HELLS_ID)}`, noLookup, resolveKind)).toMatchObject([
				{ type: "channel", url: ard_(RABIAT_SHOW) },
				{ type: "video", url: ard_(HELLS_ID) },
			]);
			await expect(parseLinks(ard_(UNKNOWN_ID), noLookup, resolveKind)).rejects.toThrow(
				new UrlParseError(`ARD Mediathek has no show or episode ${UNKNOWN_ID}`),
			);
		} finally {
			vi.unstubAllGlobals();
		}
		// A queued show ID is listed, not looked up as an episode.
		await database.rows(sql`DELETE FROM download`);
		await database.rows(sql`DELETE FROM runtime_queue_entry`);
		expect(await add(ard_(RESCHKE_ID), { flat: true, resolveKind: knownKind(database) })).toBe(22);
		// Channel search and the watched state keep the channel.
		const app = createApp({
			build: { version: "local", revision: "unknown" },
			start: "s1",
			authenticate: async () => ({ userId: 1, isAdmin: true }),
			channels: { database, mediaDir: storage.mediaDir },
		});
		const found = await app.request(`/api/channel/search/?q=${ard_(RESCHKE_ID)}`);
		expect(found.status).toBe(200);
		expect(await found.json()).toMatchObject({ channel_id: ard_(RESCHKE_ID) });
		const userId = await insertAccount(database.db, {
			username: "viewer",
			isStaff: false,
			isSuperuser: false,
			passwordHash: null,
		});
		await expect(
			changeWatched(database, noLookup, { youtubeId: ard_(RESCHKE_ID), isWatched: true, userId }),
		).resolves.toBeUndefined();
		await expect(
			changeWatched(database, noLookup, { youtubeId: ard_(UNKNOWN_ID), isWatched: true, userId }),
		).rejects.toThrow("failed to mark video as watched");
	});

	it("puts ARD queue rows into download runs alongside YouTube's", async () => {
		expect(await add(HELLS, { autoStart: true })).toBe(1);
		await database.db.insert(download).values({
			id: "jNQXAC9IVRw",
			channelId: YT_CHANNEL,
			title: "Me at the zoo",
			status: "pending",
			videoType: "videos",
			timestamp: 1,
			metadata: { channel_name: "jawed", channel_indexed: false, duration: "0:19", auto_start: true },
		});
		const now = Math.trunc(Date.now() / 1000);
		expect((await runVideoCounts(database, now)).scheduled).toBe(2);
		for (const autoOnly of [true, false]) {
			await database.rows(sql`DELETE FROM task_run_video`);
			await database.rows(sql`DELETE FROM task_run`);
			await database.rows(sql`
				INSERT INTO task_run (task_id, name, status, interruptions, data)
				VALUES ('run', 'download_pending', 'STARTED', 0, ${JSON.stringify({ auto_only: autoOnly })}::jsonb)
			`);
			await claimRunVideos(database, "run", { autoOnly }, { now, resumed: false });
			expect(await database.rows(sql`SELECT task_id, video_id FROM task_run_video ORDER BY video_id`)).toEqual([
				{ task_id: "run", video_id: ard_(HELLS_ID) },
				{ task_id: "run", video_id: "jNQXAC9IVRw" },
			]);
		}
		expect(await queued()).toMatchObject([
			{ id: ard_(HELLS_ID), metadata: expect.objectContaining({ auto_start: true }) },
			{ id: "jNQXAC9IVRw" },
		]);
	});

	it("refuses a video and a channel of different sources", async () => {
		await expect(
			database.transaction((tx) =>
				saveDownload(tx, { youtube_id: ard_(HELLS_ID), channel_id: YT_CHANNEL, title: "x", status: "pending" }),
			),
		).rejects.toThrow("belong to different sources");
		await expect(
			indexVideo(database, { youtube_id: "jNQXAC9IVRw", channel: { channel_id: WDR }, title: "x" }),
		).rejects.toThrow("belong to different sources");
		expect(await queued()).toEqual([]);
	});

	it("lists a show through its catalog for the channel scans too", async () => {
		vi.stubGlobal("fetch", recorded());
		try {
			const entries = await lastChannelVideos(noYtDlp, ard_(RESCHKE_ID), { limit: 3, sizes: SIZES });
			expect(entries.map((entry) => entry.vid_type)).toEqual(["videos", "videos", "videos"]);
			expect(entries[0]?.id).toMatch(/^ard\./);
			expect(await lastChannelVideos(noYtDlp, WDR, { sizes: SIZES })).toEqual([]);
		} finally {
			vi.unstubAllGlobals();
		}
	});

	it("subscribes ARD shows and refuses broadcasters before changing anything, on the routes and in the worker", async () => {
		vi.stubGlobal("fetch", recorded());
		try {
			expect(await add(HELLS)).toBe(1);
			expect(await add(RESCHKE, { flat: true })).toBe(22);
			for (const [id, subscribed] of [
				[YT_CHANNEL, true],
				[YT_OTHER, false],
			] as const) {
				await database.rows(sql`
					INSERT INTO channel (id, source, name, description, active, subscribed, last_refresh, overrides, metadata,
						subscription_schedule, check_generation, check_policy)
					VALUES (${id}, 'youtube', ${id}, '', true, ${subscribed}, 0, '{}', '{}', '{}', 0, 'inherit')
				`);
			}
			const subscriptions = async () =>
				database.rows(sql`SELECT id, subscribed FROM channel WHERE subscribed ORDER BY id`);
			const before = await subscriptions();
			expect(before).toEqual([{ id: YT_CHANNEL, subscribed: true }]);
			const subscribeDeps = { database, timeZone: "UTC", indexChannel: never("indexing a channel") };
			await expect(changeChannelSubscribe(subscribeDeps, WDR, true)).rejects.toThrow(SubscriptionRefusedError);
			const userId = await insertAccount(database.db, {
				username: "admin",
				isStaff: true,
				isSuperuser: true,
				passwordHash: null,
			});
			const authenticate: Authenticate = async () => ({ userId, isAdmin: true });
			const enqueued: [string, unknown][] = [];
			const app = createApp({
				build: { version: "local", revision: "unknown" },
				start: "s1",
				authenticate,
				channels: { database, mediaDir: storage.mediaDir },
				subscriptions: {
					database,
					enqueue: async (name, data) => {
						enqueued.push([name, data]);
						return "task";
					},
					timeZone: "UTC",
					// The show is indexed already.
					indexChannel: async () => {},
				},
			});
			const post = (path: string, body: unknown) =>
				app.request(path, {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify(body),
				});
			const refusal = async (response: Response) => {
				expect(response.status).toBe(400);
				return ((await response.json()) as { error: string }).error;
			};
			const broadcaster = /^An ARD broadcaster channel only collects/;
			expect(await refusal(await post(`/api/channel/${WDR}/`, { channel_subscribed: true }))).toMatch(broadcaster);
			const listed = (data: unknown[]) => post("/api/channel/", { data });
			expect(await refusal(await listed([{ channel_id: WDR, channel_subscribed: true }]))).toMatch(broadcaster);
			// A film's link subscribes the broadcaster its page names, so it is refused too.
			expect(await refusal(await listed([{ channel_id: HELLS, channel_subscribed: true }]))).toMatch(broadcaster);
			// A mixed request: the YouTube channel is neither unsubscribed nor queued for subscribing.
			const mixed = [
				{ channel_id: YT_CHANNEL, channel_subscribed: false },
				{ channel_id: YT_OTHER, channel_subscribed: true },
				{ channel_id: `${YT_OTHER} ${HELLS}`, channel_subscribed: true },
			];
			expect(await refusal(await listed(mixed))).toMatch(broadcaster);
			expect(enqueued).toEqual([]);
			expect(await subscriptions()).toEqual(before);
			// The worker path refuses the whole input before subscribing anything in it, a film read by its page.
			const worker = (urlStr: string) =>
				subscriptionHandler(
					{
						database,
						enqueue: never("enqueueing"),
						timeZone: "UTC",
						ytdlp: noYtDlp,
						resolveChannel: noLookup,
						indexChannel: never("indexing a channel"),
						queueVideos: never("queueing videos"),
						playlistArt: never("fetching playlist art"),
					},
					{ url_str: urlStr, expected_type: "channel", account_id: userId },
				).subscribe();
			await expect(worker(`${YT_OTHER} ${WDR}`)).rejects.toThrow(broadcaster);
			await expect(worker(`${YT_OTHER} ${HELLS}`)).rejects.toThrow(broadcaster);
			await expect(worker(`${YT_OTHER} ${ard_(HELLS_ID)}`)).rejects.toThrow(broadcaster);
			expect(await subscriptions()).toEqual(before);
			// A show is subscribed like a YouTube channel, by its ID and by its link.
			const show = await post(`/api/channel/${ard_(RESCHKE_ID)}/`, { channel_subscribed: true });
			expect(show.status).toBe(200);
			expect(await subscriptions()).toEqual(
				expect.arrayContaining([
					{ id: ard_(RESCHKE_ID), subscribed: true },
					{ id: YT_CHANNEL, subscribed: true },
				]),
			);
			expect(await subscriptions()).toHaveLength(2);
			expect((await listed([{ channel_id: RESCHKE, channel_subscribed: true }])).status).toBe(200);
			expect(enqueued.map(([name]) => name)).toEqual(["subscribe_to"]);
			expect(await (await app.request("/api/channel/subscribe-all/")).json()).toMatchObject({ count: 1 });
			// Following stays possible.
			const followed = await app.request(`/api/channel/${WDR}/follow/`, { method: "POST" });
			expect(await followed.json()).toEqual({ channel_id: WDR, channel_followed: true });
		} finally {
			vi.unstubAllGlobals();
		}
	});
});

describe("ARD artwork", () => {
	it("is fetched from ARD's origin only, without leaving it and within a bound", async () => {
		const root = await mkdtemp(join(tmpdir(), "ard-art-fetch-"));
		const storage = createStorage({ mediaDir: join(root, "media"), cacheDir: join(root, "cache") });
		const asked: [string, string[]][] = [];
		const thumbs = (answer: (url: string) => Response) =>
			videoThumbs({
				storage,
				appDir: join(root, "no-placeholders"),
				tools: {},
				fetch: async (url, init) => {
					asked.push([url, Object.keys(init).sort()]);
					return answer(url);
				},
				sleep: async () => {},
			});
		const episode = ard_(HELLS_ID);
		const art = "https://api.ardmediathek.de/image-service/images/urn:ard:image:1?w=1920";
		const image = () => new Response(IMAGE);
		await thumbs(image).download(episode, "https://example.com/art.jpg", { useFallback: false });
		expect(asked).toEqual([]);
		await thumbs(
			() => new Response(null, { status: 302, headers: { location: "https://example.com/art.jpg" } }),
		).download(episode, art, { useFallback: false });
		expect(asked.map(([url]) => url)).toEqual([art]);
		await thumbs(() => new Response(new Uint8Array(21 * 1024 * 1024))).download(episode, art, { useFallback: false });
		expect(await files(storage.cacheDir)).toEqual([]);
		// A YouTube thumbnail is fetched as before, wherever yt-dlp says it is.
		asked.length = 0;
		await thumbs(() => new Response(null, { status: 404 })).download("jNQXAC9IVRw", "https://example.com/art.jpg", {
			useFallback: false,
		});
		expect(asked).toEqual([["https://example.com/art.jpg", ["signal"]]]);
		await rm(root, { recursive: true, force: true });
	});

	it("names no artwork elsewhere than ARD's origin", async () => {
		const elsewhere = { src: "https://example.com/art.jpg?w={width}" };
		const fetch = recorded({
			[itemUrl(HELLS_ID)]: edited(itemUrl(HELLS_ID), (b) => ({
				widgets: [
					{
						...player(b),
						image: elsewhere,
						publicationService: { ...(player(b).publicationService as object), logo: elsewhere },
					},
				],
			})),
		});
		const found = await createArdCatalog(createArdClient({ fetch })).video(ard_(HELLS_ID));
		expect(found.info.thumbnail).toBeNull();
		expect(found.channel).not.toHaveProperty("channel_thumb_url");
	});
});

// A show built in the recorded shapes with the variants no recorded show has: an original with subtitles, told
// apart by its title and its listing, and a sign-language version, told apart by its ID; both are season 1. No
// recorded show has two seasons either, so the multi-season tests add a season 2 in the same shapes.
const SHOW = b64("crid://example.com/show");
const SHOW_CRID = "crid://example.com/show";
const STANDARD = b64("crid://example.com/episode-1");
const SUBTITLED = b64("crid://example.com/episode-1-omu");
const SIGNED = b64("crid://example.com/episode-1/gebaerdensprache");
// Season 2 of the same show, for the multi-season tests.
const SECOND = b64("crid://example.com/episode-2-1");
const OTHER_SHOW = b64("crid://example.com/other-show");
const EXAMPLE_SERVICE = { id: "b3JnYW5pemF0aW9uX0VYQU1QTEU", name: "Example", partner: "example" };
const TITLES: Record<string, string> = {
	[STANDARD]: "Folge 1 (S01/E01)",
	[SUBTITLED]: "Folge 1 (S01/E01) (OmU)",
	[SIGNED]: "Folge 1 (S01/E01) (mit Gebärdensprache)",
	[SECOND]: "Folge 1 (S02/E01)",
};
const widget = (flags: string) => ({
	type: "gridlist",
	links: {
		self: { href: `${API}/widgets/ard/asset/${SHOW}?pageNumber=0&pageSize=48&embedded=true&${flags}&single=false` },
	},
});
const FLAGLESS =
	"seasoned=true&seasonNumber=1&withAudiodescription=false&withOriginalWithSubtitle=false&withOriginalversion=false";
const SUBTITLED_LISTING =
	"seasoned=true&seasonNumber=1&withAudiodescription=false&withOriginalWithSubtitle=true&withOriginalversion=false";
const SEASON_2 =
	"seasoned=true&seasonNumber=2&withAudiodescription=false&withOriginalWithSubtitle=false&withOriginalversion=false";
type Page = Record<string, unknown>;

/** The constructed show's API; page changes the episode page an episode's own endpoint answers. */
function constructed(listings: Record<string, string[]>, page: (episode: Page) => Page = (episode) => episode): Fetch {
	const grouping = {
		id: SHOW,
		title: "Example show",
		synopsis: "Constructed",
		coreAssetType: "SEASON_SERIES",
		publicationService: EXAMPLE_SERVICE,
		widgets: [...Object.keys(listings).map(widget), widget("seasoned=false")],
	};
	const all = [...new Set(Object.values(listings).flat())];
	const teaser = (id: string) => ({
		id,
		longTitle: TITLES[id],
		broadcastedOn: "2026-12-01T20:15:00Z",
		duration: 2700,
		availableTo: "2027-12-01T20:15:00Z",
		coreAssetType: "EPISODE",
		show: { id: SHOW_CRID, coreAssetType: "SEASON_SERIES" },
		publicationService: EXAMPLE_SERVICE,
	});
	return async (url) => {
		const parsed = new URL(url);
		if (url === groupingUrl(SHOW)) return Response.json(grouping);
		if (url === groupingUrl(OTHER_SHOW)) return Response.json({ ...grouping, id: OTHER_SHOW, title: "Other show" });
		if (parsed.pathname === `/page-gateway/widgets/ard/asset/${SHOW}`) {
			const flags = Object.keys(listings).find((key) =>
				[...new URLSearchParams(key)].every(([name, value]) => parsed.searchParams.get(name) === value),
			);
			const ids = parsed.searchParams.get("seasoned") === "false" ? all : (listings[flags ?? ""] ?? []);
			return Response.json({
				teasers: ids.map(teaser),
				pagination: { pageNumber: 0, pageSize: 48, totalElements: ids.length },
			});
		}
		const episode = Object.keys(TITLES).find((id) => url === itemUrl(id));
		if (episode) {
			return Response.json({
				widgets: [
					page({
						id: episode,
						title: TITLES[episode],
						synopsis: "Constructed",
						broadcastedOn: "2026-12-01T20:15:00Z",
						availableTo: "2027-12-01T20:15:00Z",
						show: { id: SHOW, title: "Example show", coreAssetType: "SEASON_SERIES" },
						publicationService: EXAMPLE_SERVICE,
						mediaCollection: { embedded: { meta: { durationSeconds: 2700 } } },
					}),
				],
			});
		}
		return new Response("", { status: 404 });
	};
}

describe("ARD variants", () => {
	let database: Database;

	beforeAll(async () => {
		database = await createMigratedPgliteDatabase();
	});
	afterAll(async () => {
		await database.close();
	});

	const listings = { [SUBTITLED_LISTING]: [SUBTITLED], [FLAGLESS]: [STANDARD, SIGNED] };

	async function add(links: string, flat = false, fetch = constructed(listings)): Promise<number> {
		const catalogs = createArdCatalog(createArdClient({ fetch }));
		const catalog = (id: string) => (sourceOfId(id) === ard ? catalogs : null);
		const channelDeps: ChannelIndexDeps = {
			database,
			ytdlp: noYtDlp,
			sizes: async () => SIZES,
			channelArt: async () => {},
			catalog,
		};
		const pending = createPendingList(
			{
				database,
				ytdlp: noYtDlp,
				settings: async () => ({ sleepInterval: null, sizes: SIZES }),
				videoThumb: async () => {},
				channel: never("a yt-dlp channel"),
				playlist: async () => null,
				isShorts: async () => false,
				timeZone: "UTC",
				catalog,
				describedChannel: (data) => indexDescribedChannel(channelDeps, data),
			},
			{ flat },
		);
		return pending.parseUrlList(await parseLinks(links, noLookup));
	}

	async function variants(): Promise<Record<string, unknown>> {
		const rows = await database.rows(sql`SELECT id, metadata ->> 'variant' AS variant FROM download`);
		return Object.fromEntries(rows.map((row) => [row.id, row.variant]));
	}

	const expected = {
		[ard_(STANDARD)]: "standard",
		[ard_(SUBTITLED)]: "original_with_subtitles",
		[ard_(SIGNED)]: "sign_language",
	};
	const links = [SUBTITLED, SIGNED].map((id) => `${WEB}/video/${id}`).join(" ");
	const show = `${WEB}/serie/example/staffel-1/${SHOW}/1`;

	for (const flat of [true, false]) {
		it(`marks each variant the same whether listed first or linked first (${flat ? "flat" : "full"})`, async () => {
			await database.rows(sql`DELETE FROM download`);
			await database.rows(sql`DELETE FROM runtime_queue_entry`);
			await database.rows(sql`DELETE FROM channel`);
			expect(await add(show, flat)).toBe(3);
			expect(await add(links)).toBe(0);
			expect(await variants()).toEqual(expected);
			await database.rows(sql`DELETE FROM download`);
			await database.rows(sql`DELETE FROM runtime_queue_entry`);
			await database.rows(sql`DELETE FROM channel`);
			expect(await add(links)).toBe(2);
			expect(await add(show, flat)).toBe(1);
			expect(await variants()).toEqual(expected);
			// The sign-language episode stands in a season listing without flags: its ID still says what it is.
			expect(await database.rows(sql`SELECT DISTINCT channel_id FROM download`)).toEqual([{ channel_id: ard_(SHOW) }]);
		});
	}

	async function clear(): Promise<void> {
		for (const table of ["download", "runtime_queue_entry", "channel"])
			await database.rows(sql.raw(`DELETE FROM ${table}`));
	}
	async function stored() {
		return database.rows(sql`
			SELECT id, channel_id, metadata ->> 'variant' AS variant, metadata ->> 'season' AS season FROM download ORDER BY id
		`);
	}

	for (const flat of [true, false]) {
		it(`takes owner and variant from the episode page, refusing a listing that contradicts it in either order (${flat ? "flat" : "full"})`, async () => {
			const listed = { [FLAGLESS]: [STANDARD] };
			const direct = `${WEB}/video/${STANDARD}`;
			const contradictions: [(page: Page) => Page, string, string, Record<string, unknown>][] = [
				// Only the page title says "(OmU)"; the ID carries no variant suffix.
				[
					(page) => ({ ...page, title: `${TITLES[STANDARD]} (OmU)` }),
					"lists the episode as standard, its page as original_with_subtitles",
					"is stored as original_with_subtitles, its listing names standard",
					{ channel_id: ard_(SHOW), variant: "original_with_subtitles" },
				],
				// The listing files the episode under the show, its page under another one.
				[
					(page) => ({ ...page, show: { id: OTHER_SHOW, title: "Other show", coreAssetType: "SEASON_SERIES" } }),
					`lists the episode under ${ard_(SHOW)}, its page under ${ard_(OTHER_SHOW)}`,
					`is stored under ${ard_(OTHER_SHOW)}, its listing names ${ard_(SHOW)}`,
					{ channel_id: ard_(OTHER_SHOW), variant: "standard" },
				],
			];
			for (const [page, listingFirst, linkFirst, fromPage] of contradictions) {
				await clear();
				await expect(add(show, flat, constructed(listed, page))).rejects.toThrow(listingFirst);
				expect(await stored()).toEqual([]);
				expect(await add(direct, flat, constructed(listed, page))).toBe(1);
				expect(await stored()).toMatchObject([{ id: ard_(STANDARD), ...fromPage }]);
				await expect(add(show, flat, constructed(listed, page))).rejects.toThrow(linkFirst);
				expect(await stored()).toMatchObject([{ id: ard_(STANDARD), ...fromPage }]);
			}
		});
	}

	it("queues one season of a show with several and refuses an episode whose page names another season", async () => {
		const seasons = { [FLAGLESS]: [STANDARD], [SEASON_2]: [SECOND] };
		await clear();
		expect(await add(`${WEB}/serie/example/staffel-2/${SHOW}/2`, false, constructed(seasons))).toBe(1);
		expect(await stored()).toMatchObject([{ id: ard_(SECOND), season: "2" }]);
		expect(await add(show, false, constructed(seasons))).toBe(1);
		expect(await add(`${WEB}/sendung/example/${SHOW}`, false, constructed(seasons))).toBe(0);
		expect((await stored()).map((row) => [row.id, row.season])).toEqual(
			[
				[ard_(STANDARD), "1"],
				[ard_(SECOND), "2"],
			].sort(),
		);
		// The season-1 listing names an episode whose page says season 2.
		const moved = (page: Page) => (page.id === STANDARD ? { ...page, title: "Folge 1 (S02/E01)" } : page);
		for (const flat of [true, false]) {
			await clear();
			await expect(add(show, flat, constructed(seasons, moved))).rejects.toThrow(
				"lists the episode as season 1, its page as season 2",
			);
			expect(await stored()).toEqual([]);
			expect(await database.rows(sql`SELECT id FROM channel`)).toEqual([]);
		}
	});

	it("refuses a listing whose flags name a variant the episode itself does not", async () => {
		const contradicting = createArdCatalog(
			createArdClient({ fetch: constructed({ [SUBTITLED_LISTING]: [STANDARD] }) }),
		);
		await expect(contradicting.listing(ard_(SHOW))).rejects.toThrow(
			"lists the episode as original_with_subtitles, which neither its ID nor title says",
		);
		const audio =
			"seasoned=true&seasonNumber=1&withAudiodescription=true&withOriginalWithSubtitle=false&withOriginalversion=false";
		await expect(
			createArdCatalog(createArdClient({ fetch: constructed({ [audio]: [SIGNED] }) })).listing(ard_(SHOW)),
		).rejects.toThrow("lists the episode as audio_description, its ID or title says sign_language");
	});
});

describe("artwork of ARD IDs", () => {
	let database: Database;
	let root: string;

	beforeAll(async () => {
		database = await createMigratedPgliteDatabase();
		root = await mkdtemp(join(tmpdir(), "ard-art-"));
	});
	afterAll(async () => {
		await database.close();
		await rm(root, { recursive: true, force: true });
	});
	it("keeps artwork in use and removes orphaned artwork by complete stored IDs", async () => {
		const storage = createStorage({ mediaDir: join(root, "media"), cacheDir: join(root, "cache") });
		const used = ard_(HELLS_ID);
		const gone = ard_(PEPTIDE_ID);
		const show = ard_(RESCHKE_ID);
		const goneShow = ard_(SMILLA_ID);
		await database.rows(sql`
			INSERT INTO channel (id, source, name, description, active, subscribed, last_refresh, overrides, metadata,
				subscription_schedule, check_generation, check_policy)
			VALUES (${show}, 'ard', 'Reschke Fernsehen', '', true, false, 0, '{}', '{}', '{}', 0, 'inherit')
		`);
		await database.transaction((tx) =>
			saveDownload(tx, { youtube_id: used, channel_id: show, title: "x", status: "pending", vid_type: "videos" }),
		);
		const paths = [
			storage.cachePath({ kind: "video-thumb", videoId: used }),
			storage.cachePath({ kind: "video-thumb", videoId: gone }),
			storage.cachePath({ kind: "channel-art", channelId: show, artType: "thumb" }),
			storage.cachePath({ kind: "channel-art", channelId: goneShow, artType: "tvart" }),
		];
		for (const path of paths) {
			await mkdir(join(path, ".."), { recursive: true });
			await writeFile(path, "jpg");
		}
		await mkdir(join(root, "cache", "playlists"), { recursive: true });
		await cleanUpThumbnails({
			database,
			storage,
			videoThumb: async () => {},
			channelArt: async () => {},
			playlistArt: async () => {},
		});
		expect(await readdir(join(root, "cache", "videos", "a"))).toEqual([`${used}.jpg`]);
		expect(await readdir(join(root, "cache", "channels"))).toEqual([`${show}_thumb.jpg`]);
	});
});
