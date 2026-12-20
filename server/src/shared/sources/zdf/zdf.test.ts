import { readFileSync } from "node:fs";
import { mkdtemp, readdir, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../../../app.ts";
import { insertAccount } from "../../../features/auth/accounts.ts";
import {
	buildChannel,
	type ChannelIndexDeps,
	indexDescribedChannel,
} from "../../../features/channels/index-channel.ts";
import { knownKind } from "../../../features/channels/stored-kind.ts";
import { createPendingList, type PendingDeps } from "../../../features/downloads/pending.ts";
import { claimRunVideos, runVideoCounts } from "../../../features/downloads/runs.ts";
import { videoThumbs } from "../../../features/downloads/thumbnails.ts";
import { refuseOtherSourceName } from "../../../features/maintenance/manual-import.ts";
import { changeChannelSubscribe, SubscriptionRefusedError } from "../../../features/subscriptions/channel-state.ts";
import { subscriptionHandler } from "../../../features/subscriptions/subscribe.ts";
import type { Database } from "../../db/client.ts";
import { createMigratedPgliteDatabase } from "../../db/pglite.ts";
import { download } from "../../db/schema/index.ts";
import { type ResolveKind, UrlParseError } from "../../lib/url-parser.ts";
import type { Authenticate } from "../../middleware/auth.ts";
import { createStorage, type Storage } from "../../storage/index.ts";
import { watchVideoId } from "../../ytdlp/errors.ts";
import {
	CatalogError,
	downloadingSources,
	isChannelId,
	isVideoId,
	parseLinks,
	resolveKindThrough,
	sourceOfId,
	subscriptionRefusal,
	videoUrl,
	zdf,
} from "../index.ts";
import { createZdfCatalog } from "./catalog.ts";
import {
	API_ORIGIN,
	createZdfClient,
	type Fetch,
	GRAPHQL,
	MAX_EPISODES,
	MAX_SEASONS,
	TOKEN_ORIGIN,
	TOKEN_URL,
} from "./client.ts";

// ZDF Mediathek against answers recorded from its GraphQL API on 2026-12-20 (fixtures/answers.json, as the
// queries of client.ts ask for them, the access token replaced): the heute-show with its 33 episodes of 2026,
// frontal by its alias frontal-102 with the 52 episodes of 2025 and 2026, one of them also by its older name, the
// one-off documentary "Ein Tag im Juli", an announced episode without a video yet and unknown names. Faulty answers are the recorded ones edited. Nothing
// here calls the network.

const WEB = "https://www.zdf.de";
const HEUTE_SHOW = "heute-show-104";
const FRONTAL_ALIAS = "frontal-102";
const FRONTAL = "frontal-das-magazin-100";
const FILM_COLLECTION = "ein-tag-im-juli---ahrtalflut-2021-movie-100";
const FILM = "terra-x-history-ein-tag-im-juli-ahrtalflut-2021-100";
const JANUARY = "heute-show-vom-30-januar-2026-100";
const ANNOUNCED = "heute-journal-vom-20-dezember-2026-100";
// An episode of frontal and the older name ZDF still answers for it, recorded as the API resolves it.
const EPISODE = "frontal-vom-21-oktober-2025-102";
const EPISODE_ALIAS = "frontal-vom-21-oktober-2025-100";
const BROADCASTER = "zdf.broadcaster_zdf";
const YT_CHANNEL = `UC${"a".repeat(22)}`;
const YT_OTHER = `UC${"b".repeat(22)}`;
const SIZES = { channel_size: 50, live_channel_size: 50, shorts_channel_size: 50 };

const z = (id: string) => `zdf.${id}`;

// When the answers were recorded: the recorded token is valid then, whatever the wall clock says.
const RECORDED_AT = Date.parse("2026-12-20T03:00:05Z");
const clock = () => RECORDED_AT;
// The source's own client, which the routes and the worker use, reads the time from Date.
beforeEach(() => {
	vi.useFakeTimers({ toFake: ["Date"], now: RECORDED_AT });
});
afterEach(() => {
	vi.useRealTimers();
});

type Answer = { status: number; body: unknown };
const answers: Record<string, Answer> = JSON.parse(
	readFileSync(join(import.meta.dirname, "fixtures", "answers.json"), "utf8"),
);
const IMAGE = new Uint8Array(
	readFileSync(
		join(import.meta.dirname, "..", "..", "..", "..", "..", "frontend", "public", "img", "default-video-thumb.jpg"),
	),
);

/** The recording key of a request: the token, or a query's operation and variables. */
function keyOf(url: string): string {
	if (url === TOKEN_URL) return "token";
	const params = new URL(url).searchParams;
	return `${params.get("operationName")} ${params.get("variables")}`;
}
const collectionKey = (canonical: string) => `Collection ${JSON.stringify({ canonical })}`;
const episodeKey = (canonical: string) => `Episode ${JSON.stringify({ canonical })}`;
const seasonKey = (canonical: string, seasonIndex: number) =>
	`Season ${JSON.stringify({ canonical, seasonIndex, first: 100 })}`;

type Body = Record<string, unknown>;
/** A recorded answer with its body changed, for the faulty answers ZDF could send. */
function edited(key: string, change: (body: Body) => unknown): () => Response {
	const body = structuredClone(answers[key]?.body) as Body | undefined;
	if (!body) throw new Error(`no recorded answer to edit for ${key}`);
	return () => Response.json(change(body));
}
/** The item an answer of one query holds. */
const item = (body: Body) => Object.values(body.data as Body)[0] as Body;
const seasonNode = (body: Body) => ((item(body).seasons as Body).nodes as Body[])[0] as Body;
const episodes = (body: Body) => (seasonNode(body).episodes as Body).nodes as Body[];

type Routes = Record<string, () => Response>;

/** The recorded API: every request is logged, one without a recording fails the test. */
function recorded(overrides: Routes = {}): Fetch & { calls: string[]; headers: Record<string, string>[] } {
	const calls: string[] = [];
	const headers: Record<string, string>[] = [];
	const fetch = async (url: string, init: RequestInit) => {
		calls.push(url);
		headers.push({ ...(init.headers as Record<string, string>) });
		const key = keyOf(url);
		const override = overrides[key];
		if (override) return override();
		const answer = answers[key];
		if (!answer) throw new Error(`no recorded ZDF answer for ${key}`);
		return new Response(JSON.stringify(answer.body), { status: answer.status });
	};
	return Object.assign(fetch, { calls, headers });
}

const listedIn = (canonical: string, ...seasons: number[]) =>
	seasons.flatMap((index) => episodes(answers[seasonKey(canonical, index)]?.body as Body));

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

async function exists(path: string): Promise<boolean> {
	return Boolean(await stat(path).catch(() => null));
}

async function files(root: string): Promise<string[]> {
	const found = await readdir(root, { recursive: true, withFileTypes: true }).catch(() => []);
	return found.filter((entry) => entry.isFile()).map((entry) => entry.name);
}

describe("ZDF Mediathek links", () => {
	it("recognises show, season and episode links and names the slug", async () => {
		expect(
			await parseLinks(
				`${WEB}/shows/${HEUTE_SHOW} ${WEB}/magazine/${FRONTAL_ALIAS}?staffel=2025 ${WEB}/video/shows/${HEUTE_SHOW}/${JANUARY}`,
				noLookup,
			),
		).toEqual([
			{ type: "channel", url: z(HEUTE_SHOW), vid_type: "videos" },
			{ type: "channel", url: z(FRONTAL_ALIAS), vid_type: "videos", season: 2025 },
			{ type: "video", url: z(JANUARY), vid_type: "videos" },
		]);
		expect(
			await parseLinks(
				`http://zdf.de/${HEUTE_SHOW}/ ${WEB}/play/dokus/${FILM_COLLECTION}/${FILM} ${WEB}/video/${JANUARY}?at=1`,
				noLookup,
			),
		).toEqual([
			{ type: "channel", url: z(HEUTE_SHOW), vid_type: "videos" },
			{ type: "video", url: z(FILM), vid_type: "videos" },
			{ type: "video", url: z(JANUARY), vid_type: "videos" },
		]);
		// A stored ID: the broadcaster is a channel, any other ID an episode unless the caller knows better.
		expect(await parseLinks(`${BROADCASTER} ${z(JANUARY)}`, noLookup)).toEqual([
			{ type: "channel", url: BROADCASTER, vid_type: "videos" },
			{ type: "video", url: z(JANUARY), vid_type: "videos" },
		]);
		expect(await parseLinks(z(HEUTE_SHOW), noLookup, async () => "channel")).toEqual([
			{ type: "channel", url: z(HEUTE_SHOW), vid_type: "videos" },
		]);
	});

	it("stores IDs with the source's prefix and reads them back from page links", () => {
		const id = z(JANUARY);
		expect(sourceOfId(id)).toBe(zdf);
		expect(isVideoId(id) && isChannelId(z(HEUTE_SHOW)) && isChannelId(BROADCASTER)).toBe(true);
		expect(isVideoId(BROADCASTER)).toBe(false);
		expect(videoUrl(id)).toBe(`${WEB}/video/${JANUARY}`);
		expect(watchVideoId(videoUrl(id))).toBe(id);
		expect(watchVideoId(`${WEB}/video/shows/${HEUTE_SHOW}/${JANUARY}`)).toBe(id);
		expect(zdf.videoIdOfUrl(`${WEB}/shows/${HEUTE_SHOW}`)).toBeNull();
		expect(zdf.videoIdOfUrl(`http://www.zdf.de/video/${JANUARY}`)).toBeNull();
		expect(zdf.channelPageUrl?.(z(HEUTE_SHOW))).toBe(`${WEB}/${HEUTE_SHOW}`);
		expect(zdf.channelPageUrl?.(BROADCASTER)).toBeNull();
	});

	it("takes only the supported link shapes and refuses everything else with a reason", async () => {
		const refusedLink = (link: string) =>
			expect(parseLinks(link, noLookup)).rejects.toThrow(`not a ZDF Mediathek show or episode link: ${link}`);
		await refusedLink(`${WEB}/`);
		await refusedLink(`${WEB}/a/b/${HEUTE_SHOW}`);
		await refusedLink(`${WEB}/video/shows/${JANUARY}`);
		await refusedLink(`${WEB}/video/a/b/c/${JANUARY}`);
		// The site's links from before 2025 name pages the API does not know by those names.
		await refusedLink(`${WEB}/comedy/heute-show/${JANUARY}.html`);
		await refusedLink(`${WEB}/shows/Heute-Show-104`);
		await refusedLink(`${WEB}/shows/heute_show`);
		await refusedLink(`${WEB}/shows/${HEUTE_SHOW}?staffel=zwei`);
		await refusedLink(`${WEB}/shows/${HEUTE_SHOW}?staffel=1&staffel=2`);
		await refusedLink(`ftp://www.zdf.de/shows/${HEUTE_SHOW}`);
		await expect(parseLinks(`${WEB}/shows/${"a".repeat(200)}`, noLookup)).rejects.toThrow("is longer than 196");
		// The sister sites stay unsupported.
		for (const host of ["www.zdfheute.de", "www.3sat.de", "www.phoenix.de", "www.kika.de", "www.logo.de"]) {
			await expect(parseLinks(`https://${host}/video/${JANUARY}`, noLookup)).rejects.toThrow("invalid domain");
		}
	});

	it("refuses path parameters and other unsupported shapes in both of its link readers", async () => {
		for (const link of [
			`${WEB}/video/${JANUARY};unexpected`,
			`${WEB}/video/${JANUARY};`,
			`${WEB}/video/shows/${HEUTE_SHOW}/${JANUARY};a=b?at=1`,
			`${WEB}/shows/${HEUTE_SHOW};x`,
			`${WEB}/shows/${HEUTE_SHOW}/;x`,
			`${WEB}/comedy/heute-show/${JANUARY}.html`,
			`${WEB}/video/shows/${JANUARY}`,
		]) {
			await expect(parseLinks(link, noLookup), link).rejects.toThrow(
				`not a ZDF Mediathek show or episode link: ${link}`,
			);
			expect(zdf.videoIdOfUrl(link), link).toBeNull();
		}
	});

	it("never passes IDs of another source, and keeps other sources' links as they were", async () => {
		await expect(parseLinks(`${WEB}/video/ard.Y3JpZDovL2V4YW1wbGU`, noLookup)).rejects.toThrow(
			"not a ZDF Mediathek show or episode link",
		);
		await expect(parseLinks("https://www.youtube.com/watch?v=zdf.1234567", noLookup)).rejects.toThrow(
			"not a youtube ID: zdf.1234567",
		);
		await expect(parseLinks("zdf.Heute_Show", noLookup)).rejects.toThrow("not a ZDF Mediathek show or episode link");
		expect(zdf.videoIdOfUrl("https://www.ardmediathek.de/video/Y3JpZDovL2V4YW1wbGU")).toBeNull();
		expect(await parseLinks("jNQXAC9IVRw https://www.ardmediathek.de/video/Y3JpZDovL2V4YW1wbGU", noLookup)).toEqual([
			{ type: "video", url: "jNQXAC9IVRw", vid_type: "unknown" },
			{ type: "video", url: "ard.Y3JpZDovL2V4YW1wbGU", vid_type: "videos" },
		]);
	});

	it("is refused by manual import before the YouTube guess reads the end of the name", () => {
		for (const name of [
			`${z(JANUARY)}.mp4`,
			`Film [${z(JANUARY)}].mp4`,
			`Film-${z(JANUARY)}.mkv`,
			`Film ${z(FILM)}.mp4`,
			`${BROADCASTER}.mp4`,
		]) {
			expect(() => refuseOtherSourceName(`/i/${name}`), name).toThrow("Manual import takes YouTube videos only");
		}
		expect(() => refuseOtherSourceName("/i/a kzdf.jNQXAC9IVRw.mp4")).not.toThrow();
	});
});

describe("ZDF Mediathek API client", () => {
	it("asks for a token once, sends it with every query and renews it when the API refuses it", async () => {
		let refusals = 1;
		const fetch = recorded({
			[collectionKey(HEUTE_SHOW)]: () => {
				if (refusals-- > 0) return new Response("", { status: 403 });
				return Response.json(answers[collectionKey(HEUTE_SHOW)]?.body);
			},
		});
		const client = createZdfClient({ fetch, now: () => 1_797_700_000_000 });
		expect((await client.collection(HEUTE_SHOW)).title).toBe("heute-show");
		await client.video(JANUARY);
		expect(fetch.calls.filter((url) => url === TOKEN_URL)).toHaveLength(2);
		expect(fetch.calls.every((url) => url === TOKEN_URL || url.startsWith(`${GRAPHQL}?`))).toBe(true);
		const queries = fetch.headers.filter((_, index) => fetch.calls[index] !== TOKEN_URL);
		for (const headers of queries) {
			expect(headers).toMatchObject({
				"api-auth": "Bearer 0123456789abcdef0123456789abcdef01234567",
				"apollo-require-preflight": "true",
			});
		}
		// A token past the end it names is asked for again.
		const later = recorded();
		const lapsing = createZdfClient({ fetch: later, now: () => 1_797_813_365_000 });
		await lapsing.video(JANUARY);
		await lapsing.video(JANUARY);
		expect(later.calls.filter((url) => url === TOKEN_URL)).toHaveLength(2);
		// A token refused twice fails with a reason.
		const refusing = recorded({ [collectionKey(HEUTE_SHOW)]: () => new Response("", { status: 403 }) });
		await expect(createZdfClient({ fetch: refusing, now: clock }).collection(HEUTE_SHOW)).rejects.toThrow(
			"ZDF Mediathek refused its access token for show heute-show-104",
		);
	});

	it("shares one token between concurrent queries and drops only the token the API refused", async () => {
		const replay = recorded();
		let coldTokens = 0;
		const cold: Fetch = async (url, init) => {
			if (url === TOKEN_URL) {
				coldTokens += 1;
				await new Promise((resolve) => setTimeout(resolve, 10));
			}
			return replay(url, init);
		};
		const client = createZdfClient({ fetch: cold, now: clock });
		await Promise.all([client.collection(HEUTE_SHOW), client.video(JANUARY), client.video(JANUARY)]);
		expect(coldTokens).toBe(1);

		// The first token is refused late for one query, after another query renewed it already.
		const issued = ["a", "b", "c"].map((letter) => letter.repeat(40));
		let tokens = 0;
		const sent: string[] = [];
		let release = () => {};
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		const racing: Fetch = async (url, init) => {
			if (url === TOKEN_URL) return Response.json({ ...(answers.token?.body as Body), token: issued[tokens++] });
			const auth = (init.headers as Record<string, string>)["api-auth"] ?? "";
			sent.push(`${keyOf(url).split(" ")[0]} ${auth}`);
			if (auth === `Bearer ${issued[0]}`) {
				if (keyOf(url).startsWith("Collection")) await gate;
				return new Response("", { status: 403 });
			}
			return replay(url, init);
		};
		const racer = createZdfClient({ fetch: racing, now: clock });
		const late = racer.collection(HEUTE_SHOW);
		expect((await racer.video(JANUARY)).canonical).toBe(JANUARY);
		release();
		expect((await late).canonical).toBe(HEUTE_SHOW);
		expect(tokens).toBe(2);
		expect(sent).toEqual([
			`Collection Bearer ${issued[0]}`,
			`Episode Bearer ${issued[0]}`,
			`Episode Bearer ${issued[1]}`,
			`Collection Bearer ${issued[1]}`,
		]);
	});

	it("follows a season's pages to the end and fails when they do not add up", async () => {
		const season = { index: 0, number: 2026, countEpisodes: 33 };
		const all = listedIn(HEUTE_SHOW, 0);
		const pages = (pageSize: number, change: (page: number, body: Body) => Body = (_, body) => body) => {
			const fetch = recorded();
			const inner = async (url: string, init: RequestInit & { signal: AbortSignal }) => {
				const params = new URL(url).searchParams;
				if (params.get("operationName") !== "Season") return fetch(url, init);
				fetch.calls.push(url);
				const variables = JSON.parse(params.get("variables") ?? "{}") as { after?: string };
				const from = variables.after === undefined ? 0 : Number(variables.after);
				const body = structuredClone(answers[seasonKey(HEUTE_SHOW, 0)]?.body) as Body;
				const node = seasonNode(body);
				const next = from + pageSize;
				node.episodes = {
					nodes: all.slice(from, next),
					pageInfo: { hasNextPage: next < all.length, endCursor: String(next) },
				};
				return Response.json(change(from / pageSize, body));
			};
			return Object.assign(inner, { calls: fetch.calls });
		};
		const read = (fetch: Fetch, pageSize = 10) =>
			createZdfClient({ fetch, pageSize, now: clock }).season(HEUTE_SHOW, season);
		const whole = pages(10);
		expect((await read(whole)).map((found) => found.canonical)).toEqual(all.map((found) => found.canonical));
		expect(whole.calls.filter((url) => url.includes("operationName=Season"))).toHaveLength(4);
		const failsWith = (change: (page: number, body: Body) => Body, message: string) =>
			expect(read(pages(10, change))).rejects.toThrow(message);
		await failsWith((page, body) => {
			if (page === 3) (seasonNode(body).episodes as Body).nodes = [];
			return body;
		}, "30 of the 33 episodes it counts");
		await failsWith((page, body) => {
			if (page === 1) seasonNode(body).countEpisodes = 34;
			return body;
		}, "pages that do not belong to one listing");
		await failsWith((page, body) => {
			if (page === 2) (seasonNode(body).episodes as Body).nodes = episodes(body).slice(0, 1).concat(all.slice(0, 1));
			return body;
		}, `episode ${JANUARY} twice`);
		await failsWith((page, body) => {
			if (page === 0) seasonNode(body).number = 2025;
			return body;
		}, "sent season 2025 for season 2026");
		await failsWith((page, body) => {
			if (page === 0) ((seasonNode(body).episodes as Body).pageInfo as Body).endCursor = null;
			return body;
		}, "a page that leads nowhere");
		await failsWith((page, body) => {
			if (page === 0) (seasonNode(body).episodes as Body).nodes = all.slice(0, 11);
			return body;
		}, "a page longer than its page size");
		await failsWith((page, body) => {
			if (page === 0) item(body).canonical = FRONTAL;
			return body;
		}, `sent show ${FRONTAL} for season 2026 of show ${HEUTE_SHOW}`);
		await expect(
			createZdfClient({ fetch: recorded(), now: clock }).season(HEUTE_SHOW, {
				...season,
				countEpisodes: MAX_EPISODES + 1,
			}),
		).rejects.toThrow(`more than ${MAX_EPISODES} episodes`);
		// A listing that never ends still does.
		const endless = pages(1, (page, body) => {
			const episodesOf = seasonNode(body).episodes as Body;
			episodesOf.nodes = [{ ...all[0], canonical: `endless-${page}-100` }];
			(episodesOf.pageInfo as Body).hasNextPage = true;
			seasonNode(body).countEpisodes = 2_000;
			return body;
		});
		await expect(
			createZdfClient({ fetch: endless, pageSize: 1, now: clock }).season(HEUTE_SHOW, {
				...season,
				countEpisodes: 2_000,
			}),
		).rejects.toThrow("more than 100 pages");
	});

	it("bounds the seasons it reads and refuses a page that leads back to an earlier one", async () => {
		const many = recorded({
			[collectionKey(HEUTE_SHOW)]: edited(collectionKey(HEUTE_SHOW), (body) => {
				(item(body).seasons as Body).nodes = Array.from({ length: MAX_SEASONS + 1 }, (_, index) => ({
					number: 2026 - index,
					countEpisodes: 1,
				}));
				return body;
			}),
		});
		await expect(createZdfClient({ fetch: many, now: clock }).collection(HEUTE_SHOW)).rejects.toThrow(
			`more than ${MAX_SEASONS} seasons`,
		);
		// Every page names the same place to go on from, while the episodes on it change.
		const all = listedIn(HEUTE_SHOW, 0);
		const replay = recorded();
		let page = 0;
		const looping: Fetch = async (url, init) => {
			if (new URL(url).searchParams.get("operationName") !== "Season") return replay(url, init);
			const body = structuredClone(answers[seasonKey(HEUTE_SHOW, 0)]?.body) as Body;
			const from = page * 10;
			page += 1;
			seasonNode(body).episodes = {
				nodes: all.slice(from, from + 10),
				pageInfo: { hasNextPage: from + 10 < all.length, endCursor: "the-same-cursor" },
			};
			return Response.json(body);
		};
		await expect(
			createZdfClient({ fetch: looping, now: clock, pageSize: 10 }).season(HEUTE_SHOW, {
				index: 0,
				number: 2026,
				countEpisodes: 33,
			}),
		).rejects.toThrow("a page that leads back to an earlier one");
	});

	it("resolves a proven alias to its canonical and refuses an answer for another item", async () => {
		const fetch = recorded();
		expect((await createZdfClient({ fetch, now: clock }).collection(FRONTAL_ALIAS)).canonical).toBe(FRONTAL);
		expect(fetch.calls.map(keyOf)).toEqual(["token", collectionKey(FRONTAL_ALIAS), collectionKey(FRONTAL)]);
		const other = recorded({
			[collectionKey(FRONTAL)]: edited(collectionKey(FRONTAL), (body) => {
				item(body).id = "p12_sendebereich_0";
				return body;
			}),
		});
		await expect(createZdfClient({ fetch: other, now: clock }).collection(FRONTAL_ALIAS)).rejects.toThrow(
			`ZDF Mediathek sent ${FRONTAL}, which is not the same item for show ${FRONTAL_ALIAS}`,
		);
		const renamed = recorded({
			[episodeKey(JANUARY)]: edited(episodeKey(JANUARY), (body) => {
				item(body).canonical = "heute-show-vom-6-februar-2026-100";
				return body;
			}),
		});
		await expect(createZdfClient({ fetch: renamed, now: clock }).video(JANUARY)).rejects.toThrow(
			"which is not the same item",
		);
	});

	it("fails with a readable reason", async () => {
		const failsWith = async (routes: Routes, message: string) => {
			await expect(createZdfClient({ fetch: recorded(routes), now: clock }).collection(HEUTE_SHOW)).rejects.toThrow(
				message,
			);
		};
		await failsWith({ [collectionKey(HEUTE_SHOW)]: () => new Response("", { status: 500 }) }, "answered HTTP 500");
		await failsWith({ [collectionKey(HEUTE_SHOW)]: () => new Response("<html>") }, "sent no JSON");
		await failsWith(
			{ [collectionKey(HEUTE_SHOW)]: () => Response.json({ errors: [{ message: "Cannot query field" }] }) },
			"ZDF Mediathek answered with an error for show heute-show-104",
		);
		await failsWith(
			{ [collectionKey(HEUTE_SHOW)]: () => Response.json({ data: { smartCollectionByCanonical: null } }) },
			"ZDF Mediathek sent an unexpected answer for show heute-show-104",
		);
		await failsWith(
			{ token: () => Response.json({ type: "Bearer" }) },
			"sent an unexpected answer for an access token",
		);
		await expect(createZdfClient({ fetch: recorded(), now: clock }).collection("no-such-show-100")).rejects.toThrow(
			new CatalogError("ZDF Mediathek has no show no-such-show-100", "unavailable"),
		);
	});

	it("stays on its origins, reads a bounded answer and times out while the body is still arriving", async () => {
		const away = recorded({
			[collectionKey(HEUTE_SHOW)]: () =>
				new Response(null, { status: 302, headers: { location: "https://example.com/graphql" } }),
		});
		await expect(createZdfClient({ fetch: away, now: clock }).collection(HEUTE_SHOW)).rejects.toThrow(
			"to another site",
		);
		expect(away.calls.some((url) => url.startsWith("https://example.com"))).toBe(false);
		// The access token goes to the API's origin only, not even to the token's.
		const toTokenOrigin = recorded({
			[collectionKey(HEUTE_SHOW)]: () => new Response(null, { status: 302, headers: { location: TOKEN_URL } }),
		});
		await expect(createZdfClient({ fetch: toTokenOrigin, now: clock }).collection(HEUTE_SHOW)).rejects.toThrow(
			"to another site",
		);
		expect(toTokenOrigin.calls.filter((url) => url === TOKEN_URL)).toHaveLength(1);
		for (const [index, url] of toTokenOrigin.calls.entries()) {
			if (!url.startsWith(`${API_ORIGIN}/`)) expect(toTokenOrigin.headers[index], url).not.toHaveProperty("api-auth");
		}
		const tokenAway = recorded({
			token: () => new Response(null, { status: 302, headers: { location: `${API_ORIGIN}/token` } }),
		});
		await expect(createZdfClient({ fetch: tokenAway, now: clock }).collection(HEUTE_SHOW)).rejects.toThrow(
			"to another site",
		);
		expect(tokenAway.calls.some((url) => url.startsWith(API_ORIGIN))).toBe(false);
		expect(TOKEN_ORIGIN).not.toBe(API_ORIGIN);
		await expect(
			createZdfClient({ fetch: recorded(), limits: { maxBytes: 500 } }).collection(HEUTE_SHOW),
		).rejects.toThrow("an answer too large to read");
		const slow: Fetch = async (url, init) => {
			if (url === TOKEN_URL) return Response.json(answers.token?.body);
			const body = new ReadableStream({
				start(controller) {
					controller.enqueue(new TextEncoder().encode("{"));
					init.signal.addEventListener("abort", () => controller.error(init.signal.reason));
				},
			});
			return new Response(body);
		};
		await expect(createZdfClient({ fetch: slow, limits: { timeoutMs: 50 } }).collection(HEUTE_SHOW)).rejects.toThrow(
			"ZDF Mediathek did not answer in time for show heute-show-104",
		);
	});
});

describe("indexing ZDF links", () => {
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
		root = await mkdtemp(join(tmpdir(), "zdf-index-"));
		storage = createStorage({ mediaDir: join(root, "media"), cacheDir: join(root, "cache") });
		fetch = recorded();
		imageRequests = [];
	});

	/** The pending list as the extract job builds it, its artwork written to a cache of its own. */
	function deps(): PendingDeps {
		const catalogs = createZdfCatalog(createZdfClient({ fetch, now: clock }));
		const catalog = (id: string) => (sourceOfId(id) === zdf ? catalogs : null);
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
		return database.rows(sql`SELECT id, source, name, description, metadata FROM channel ORDER BY name`);
	}
	const thumbPath = (videoId: string) => storage.cachePath({ kind: "video-thumb", videoId });
	const cached = () => files(storage.cacheDir);

	/** Nothing of a failed import is left: no rows, no channels, no artwork. */
	async function storedNothing(): Promise<void> {
		expect(await queued()).toEqual([]);
		expect(await channels()).toEqual([]);
		expect(await cached()).toEqual([]);
	}

	it("makes the heute-show a channel with all its listed episodes in broadcast order", async () => {
		const listing = await createZdfCatalog(createZdfClient({ fetch: recorded(), now: clock })).listing(z(HEUTE_SHOW));
		const recordedEpisodes = listedIn(HEUTE_SHOW, 0);
		expect(listing.videos.map((video) => video.id)).toEqual(
			recordedEpisodes.map((found) => z(found.canonical as string)).reverse(),
		);
		const times = listing.videos.map((video) => Number(video.info.timestamp));
		expect(times).toEqual([...times].sort((a, b) => b - a));

		expect(await add(`${WEB}/shows/${HEUTE_SHOW}`)).toBe(33);
		const [show, ...others] = await channels();
		expect(others).toEqual([]);
		expect(show).toMatchObject({
			id: z(HEUTE_SHOW),
			source: "zdf",
			name: "heute-show",
			metadata: {
				channel_kind: "show",
				channel_show_type: "DEFAULT_WITH_SECTIONS",
				channel_publisher: { id: null, name: "ZDF", partner: null },
				channel_tabs: ["videos"],
			},
		});
		expect(String(show?.description)).toMatch(/^Deutschlands beliebteste Satire-Show/);
		const art = show?.metadata as Record<string, unknown>;
		expect(art.channel_thumb_url).toMatch(/^https:\/\/www\.zdf\.de\/assets\/.*~1200x1200/);
		expect(art.channel_tvart_url).toMatch(/~1920x1080/);
		const rows = await queued();
		expect(rows).toHaveLength(33);
		expect(new Set(rows.map((row) => [row.source, row.channel_id].join()))).toEqual(new Set([`zdf,${z(HEUTE_SHOW)}`]));
		const first = rows.find((row) => row.id === z(JANUARY));
		expect(first).toMatchObject({ title: "heute-show vom 30. Januar 2026" });
		expect(first?.metadata).toMatchObject({
			channel_name: "heute-show",
			channel_indexed: true,
			duration: "36m 57s",
			published: Date.parse("2026-01-30T21:30:00Z") / 1000,
			variant: "standard",
			season: 2026,
			episode: 1,
			available_until: Date.parse("2027-01-30T22:00:00Z") / 1000,
		});
		expect(String(first?.metadata.description)).toMatch(/^Oliver Welke, Gisa Flake/);
		expect(rows.map((row) => row.metadata.episode).sort((a, b) => Number(a) - Number(b))).toEqual(
			Array.from({ length: 33 }, (_, index) => index + 1),
		);
		for (const row of rows) expect(await exists(thumbPath(row.id)), row.id).toBe(true);
		expect(await exists(storage.cachePath({ kind: "channel-art", channelId: z(HEUTE_SHOW), artType: "thumb" }))).toBe(
			true,
		);
		expect(fetch.calls.every((url) => url === TOKEN_URL || url.startsWith(`${GRAPHQL}?`))).toBe(true);
		expect(imageRequests.every((url) => url.startsWith("https://www.zdf.de/assets/"))).toBe(true);
		// Adding a show costs a token, its collection, one page per season and the collection again to store the
		// channel, then one answer per new episode.
		expect(fetch.calls.map(keyOf).filter((key) => !key.startsWith("Episode"))).toEqual([
			"token",
			collectionKey(HEUTE_SHOW),
			seasonKey(HEUTE_SHOW, 0),
			collectionKey(HEUTE_SHOW),
		]);
		expect(fetch.calls.filter((url) => keyOf(url).startsWith("Episode"))).toHaveLength(33);
	});

	it("lists every season a show has, and one season for a season link", async () => {
		expect(await add(`${WEB}/magazine/${FRONTAL}`, { flat: true })).toBe(52);
		const seasons = (await queued()).map((row) => row.metadata.season);
		expect(seasons.filter((season) => season === 2025)).toHaveLength(28);
		expect(seasons.filter((season) => season === 2026)).toHaveLength(24);
		for (const row of await queued()) expect(await exists(thumbPath(row.id)), row.id).toBe(false);
		await database.rows(sql`DELETE FROM download`);
		await database.rows(sql`DELETE FROM runtime_queue_entry`);
		await database.rows(sql`DELETE FROM channel`);
		expect(await add(`${WEB}/magazine/${FRONTAL}?staffel=2025`, { flat: true })).toBe(28);
		expect(new Set((await queued()).map((row) => row.metadata.season))).toEqual(new Set([2025]));
		await expect(add(`${WEB}/magazine/${FRONTAL}?staffel=2019`, { flat: true })).rejects.toThrow(
			`ZDF Mediathek lists no season 2019 of show ${FRONTAL}`,
		);
	});

	it("gives an alias and its canonical link the same single channel", async () => {
		expect(await add(`${WEB}/magazine/${FRONTAL_ALIAS}`, { flat: true })).toBe(52);
		expect(await add(`${WEB}/magazine/${FRONTAL}`, { flat: true })).toBe(0);
		expect(await add(z(FRONTAL_ALIAS), { flat: true, resolveKind: async () => "channel" })).toBe(0);
		expect((await channels()).map((row) => [row.id, row.name])).toEqual([[z(FRONTAL), "frontal - das Magazin"]]);
		expect(new Set((await queued()).map((row) => row.channel_id))).toEqual(new Set([z(FRONTAL)]));
	});

	it("resolves an episode link to its show and stores the episode once however it was reached", async () => {
		const link = `${WEB}/video/shows/${HEUTE_SHOW}/${JANUARY}`;
		const expected = {
			id: z(JANUARY),
			source: "zdf",
			channel_id: z(HEUTE_SHOW),
			metadata: expect.objectContaining({ season: 2026, episode: 1, variant: "standard", channel_name: "heute-show" }),
		};
		expect(await add(link)).toBe(1);
		expect(await queued()).toMatchObject([expected]);
		expect(await channels()).toMatchObject([
			{ id: z(HEUTE_SHOW), name: "heute-show", metadata: { channel_kind: "show" } },
		]);
		const linkFirst = (await queued())[0];
		expect(await add(`${WEB}/shows/${HEUTE_SHOW}`, { flat: true })).toBe(32);
		expect((await queued()).find((row) => row.id === z(JANUARY))).toEqual(linkFirst);
		// The other order: the listing first, then the link, gives the same row.
		await database.rows(sql`DELETE FROM download`);
		await database.rows(sql`DELETE FROM runtime_queue_entry`);
		await database.rows(sql`DELETE FROM channel`);
		expect(await add(`${WEB}/shows/${HEUTE_SHOW}`, { flat: true })).toBe(33);
		expect(await add(link)).toBe(0);
		expect(await add(`${WEB}/video/${JANUARY}`)).toBe(0);
		const listingFirst = (await queued()).find((row) => row.id === z(JANUARY));
		const comparable = (row?: Row) => ({ ...row, metadata: { ...row?.metadata, timestamp: 0, vid_thumb_url: null } });
		expect(comparable(listingFirst)).toEqual(comparable(linkFirst));
		expect((await channels()).map((row) => row.id)).toEqual([z(HEUTE_SHOW)]);
	});

	it("files a one-off film under the broadcaster ZDF, never under its own collection", async () => {
		expect(await add(`${WEB}/dokus/${FILM_COLLECTION}`)).toBe(1);
		expect(await add(`${WEB}/video/dokus/${FILM_COLLECTION}/${FILM}`)).toBe(0);
		const rows = await queued();
		expect(rows).toMatchObject([
			{
				id: z(FILM),
				channel_id: BROADCASTER,
				title: "Ein Tag im Juli - Ahrtalflut 2021",
				metadata: expect.objectContaining({
					channel_name: "ZDF",
					season: null,
					episode: null,
					variant: "standard",
					available_until: Date.parse("2031-05-14T21:59:00Z") / 1000,
				}),
			},
		]);
		const stored = await channels();
		expect(stored).toMatchObject([
			{ id: BROADCASTER, source: "zdf", name: "ZDF", metadata: { channel_kind: "broadcaster", channel_tabs: [] } },
		]);
		expect(stored).toHaveLength(1);
		expect(subscriptionRefusal(BROADCASTER)).toMatch(/^The ZDF broadcaster channel only collects/);
		// Its stored ID is a channel, which lists nothing of its own: adding it is refused, not an empty success.
		await expect(add(BROADCASTER)).rejects.toThrow("ZDF is the broadcaster channel, which lists no episodes");
		// The film's link alone files it the same way.
		await database.rows(sql`DELETE FROM download`);
		await database.rows(sql`DELETE FROM channel`);
		expect(await add(`${WEB}/video/dokus/${FILM_COLLECTION}/${FILM}`)).toBe(1);
		expect(await queued()).toMatchObject([{ id: z(FILM), channel_id: BROADCASTER }]);
	});

	it("stores nothing for an unknown slug, an announced episode or a ZDF error, and says why", async () => {
		await expect(add(`${WEB}/video/no-such-episode-100`)).rejects.toThrow(
			"ZDF Mediathek has no episode no-such-episode-100",
		);
		await expect(add(`${WEB}/shows/no-such-show-100`)).rejects.toThrow("ZDF Mediathek has no show no-such-show-100");
		await expect(add(`${WEB}/video/${ANNOUNCED}`)).rejects.toThrow(
			`ZDF Mediathek offers no video of episode ${ANNOUNCED} yet`,
		);
		await storedNothing();
		fetch = recorded({ [seasonKey(HEUTE_SHOW, 0)]: () => new Response("", { status: 502 }) });
		await expect(add(`${WEB}/shows/${HEUTE_SHOW}`)).rejects.toThrow("ZDF Mediathek answered HTTP 502");
		await storedNothing();
		fetch = recorded({ token: () => new Response("", { status: 503 }) });
		await expect(add(`${WEB}/shows/${HEUTE_SHOW}`)).rejects.toThrow(
			"ZDF Mediathek answered HTTP 503 for an access token",
		);
		await storedNothing();
	});

	it("fails on an incomplete answer instead of importing part of it, leaving no artwork behind", async () => {
		const failsWith = async (links: string, routes: Routes, message: string) => {
			fetch = recorded(routes);
			await expect(add(links)).rejects.toThrow(message);
			await storedNothing();
		};
		const show = `${WEB}/shows/${HEUTE_SHOW}`;
		const unexpected = "ZDF Mediathek sent an unexpected answer";
		const LAST = "heute-show-vom-18-dezember-2026-100";
		const lastEpisode = (change: (found: Body) => void) =>
			edited(episodeKey(LAST), (body) => {
				change(item(body));
				return body;
			});
		await failsWith(show, { [episodeKey(LAST)]: lastEpisode((found) => delete found.title) }, unexpected);
		await failsWith(show, { [episodeKey(LAST)]: lastEpisode((found) => (found.title = " ")) }, unexpected);
		await failsWith(
			show,
			{ [episodeKey(LAST)]: lastEpisode((found) => (found.editorialDate = null)) },
			`names no broadcast date for episode ${LAST}`,
		);
		await failsWith(
			show,
			{ [episodeKey(LAST)]: lastEpisode((found) => (found.editorialDate = "2026-02-30T21:30:00.000000+00:00")) },
			'sent the malformed time "2026-02-30T21:30:00.000000+00:00"',
		);
		await failsWith(
			show,
			{
				[episodeKey(LAST)]: lastEpisode((found) => {
					(found.availability as Body).vod = { visibleTo: "2027-12-18T22:00:00" };
				}),
			},
			'sent the malformed time "2027-12-18T22:00:00"',
		);
		await failsWith(
			show,
			{
				[seasonKey(HEUTE_SHOW, 0)]: edited(seasonKey(HEUTE_SHOW, 0), (body) => {
					episodes(body).pop();
					return body;
				}),
			},
			"32 of the 33 episodes it counts",
		);
		await failsWith(
			show,
			{
				[collectionKey(HEUTE_SHOW)]: edited(collectionKey(HEUTE_SHOW), (body) => {
					delete item(body).seasons;
					return body;
				}),
			},
			"names no listing of its episodes",
		);
		await failsWith(
			show,
			{
				[collectionKey(HEUTE_SHOW)]: edited(collectionKey(HEUTE_SHOW), (body) => {
					(item(body).seasons as Body).pageInfo = { hasNextPage: true };
					return body;
				}),
			},
			"more than 100 seasons",
		);
		await failsWith(
			show,
			{ [episodeKey(LAST)]: () => Response.json({ data: { videoByCanonical: null } }) },
			unexpected,
		);
		await failsWith(
			show,
			{
				[collectionKey(HEUTE_SHOW)]: edited(collectionKey(HEUTE_SHOW), (body) => {
					(item(body).seasons as Body).nodes = Array.from({ length: MAX_SEASONS + 1 }, (_, index) => ({
						number: 2026 - index,
						countEpisodes: 1,
					}));
					return body;
				}),
			},
			`more than ${MAX_SEASONS} seasons`,
		);
		// A published episode whose media name no length is incomplete, not an announcement to leave for later.
		const withoutLength = (found: Body) => {
			for (const node of (found.currentMedia as Body).nodes as Body[]) delete node.duration;
		};
		await failsWith(
			show,
			{
				[seasonKey(HEUTE_SHOW, 0)]: edited(seasonKey(HEUTE_SHOW, 0), (body) => {
					withoutLength(episodes(body).find((found) => found.canonical === JANUARY) as Body);
					return body;
				}),
			},
			`sent a published episode without a playable video for episode ${JANUARY}`,
		);
		const january = (change: (found: Body) => void) =>
			edited(episodeKey(JANUARY), (body) => {
				change(item(body));
				return body;
			});
		await failsWith(
			`${WEB}/video/${JANUARY}`,
			{ [episodeKey(JANUARY)]: january(withoutLength) },
			`sent a published episode without a playable video for episode ${JANUARY}`,
		);
		// An answer that leaves out whose episode it is says nothing: only an explicit null names no show.
		await failsWith(
			`${WEB}/video/${JANUARY}`,
			{ [episodeKey(JANUARY)]: january((found) => delete found.smartCollection) },
			unexpected,
		);
		await failsWith(
			show,
			{
				[seasonKey(HEUTE_SHOW, 0)]: edited(seasonKey(HEUTE_SHOW, 0), (body) => {
					delete (episodes(body)[0] as Body).smartCollection;
					return body;
				}),
			},
			unexpected,
		);
	});

	it("refuses answers whose identities contradict each other, in either order", async () => {
		const failsWith = async (links: string, routes: Routes, message: string) => {
			fetch = recorded(routes);
			await expect(add(links)).rejects.toThrow(message);
		};
		const show = `${WEB}/shows/${HEUTE_SHOW}`;
		const elsewhere = edited(episodeKey(JANUARY), (body) => {
			item(body).smartCollection = { canonical: FRONTAL, title: "frontal - das Magazin", collectionType: "DEFAULT" };
			return body;
		});
		await failsWith(
			show,
			{ [episodeKey(JANUARY)]: elsewhere },
			`lists the episode under ${z(HEUTE_SHOW)}, its page under ${z(FRONTAL)}`,
		);
		expect(await queued()).toEqual([]);
		// The link first: the episode is stored under the show its page names, which the listing then contradicts.
		fetch = recorded({ [episodeKey(JANUARY)]: elsewhere });
		expect(await add(`${WEB}/video/${JANUARY}`)).toBe(1);
		fetch = recorded();
		await expect(add(show, { flat: true })).rejects.toThrow(
			`${z(JANUARY)} is stored under ${z(FRONTAL)}, its listing names ${z(HEUTE_SHOW)}`,
		);
		await database.rows(sql`DELETE FROM download`);
		await database.rows(sql`DELETE FROM channel`);
		await failsWith(
			show,
			{
				[episodeKey(JANUARY)]: edited(episodeKey(JANUARY), (body) => {
					item(body).episodeInfo = { seasonNumber: 2026, episodeNumber: 7 };
					return body;
				}),
			},
			"lists the episode as episode 1, its page as episode 7",
		);
		await failsWith(
			show,
			{
				[seasonKey(HEUTE_SHOW, 0)]: edited(seasonKey(HEUTE_SHOW, 0), (body) => {
					((episodes(body)[0] as Body).episodeInfo as Body).seasonNumber = 2025;
					return body;
				}),
			},
			"lists season 2025 as season 2026",
		);
		await failsWith(
			show,
			{
				[seasonKey(HEUTE_SHOW, 0)]: edited(seasonKey(HEUTE_SHOW, 0), (body) => {
					(episodes(body)[0] as Body).smartCollection = { canonical: FRONTAL, title: "x", collectionType: "DEFAULT" };
					return body;
				}),
			},
			`lists an episode of ${FRONTAL}`,
		);
		expect(await queued()).toEqual([]);
	});

	it("refuses an episode page that names another item than its listing, for episodes and films", async () => {
		const otherItem = (key: string) =>
			edited(key, (body) => {
				item(body).id = "00000000-0000-4000-8000-000000000000";
				return body;
			});
		fetch = recorded({ [episodeKey(JANUARY)]: otherItem(episodeKey(JANUARY)) });
		await expect(add(`${WEB}/shows/${HEUTE_SHOW}`)).rejects.toThrow(
			`ZDF Mediathek lists another item than its page for episode ${JANUARY}`,
		);
		await storedNothing();
		fetch = recorded({ [episodeKey(FILM)]: otherItem(episodeKey(FILM)) });
		await expect(add(`${WEB}/dokus/${FILM_COLLECTION}`)).rejects.toThrow(
			`ZDF Mediathek lists another item than its page for episode ${FILM}`,
		);
		await storedNothing();
	});

	it("refuses text the archive cannot store before it stores anything", async () => {
		const show = `${WEB}/shows/${HEUTE_SHOW}`;
		// January is the oldest episode, so it would be stored last.
		for (const text of ["Oliver Welke\u0000", "Oliver Welke \ud800"]) {
			fetch = recorded({
				[episodeKey(JANUARY)]: edited(episodeKey(JANUARY), (body) => {
					item(body).leadParagraph = text;
					return body;
				}),
			});
			for (const link of [show, `${show}?staffel=2026`, `${WEB}/video/${JANUARY}`]) {
				await expect(add(link)).rejects.toThrow(`${z(JANUARY)}: its source sent text the archive cannot store`);
				await storedNothing();
				expect(imageRequests).toEqual([]);
			}
		}
		fetch = recorded({
			[collectionKey(HEUTE_SHOW)]: edited(collectionKey(HEUTE_SHOW), (body) => {
				item(body).infoText = "Satire\u0000";
				return body;
			}),
		});
		for (const link of [show, `${WEB}/video/${JANUARY}`]) {
			await expect(add(link)).rejects.toThrow("its source sent text the archive cannot store");
			await storedNothing();
			expect(imageRequests).toEqual([]);
		}
	});

	it("checks an episode alias for duplicates by the episode it names, in either order", async () => {
		const canonical = `${WEB}/video/${EPISODE}`;
		const alias = `${WEB}/video/${EPISODE_ALIAS}`;
		const everything = async () => ({
			rows: await database.rows(sql`SELECT * FROM download ORDER BY id`),
			queue: await database.rows(sql`SELECT value, position FROM runtime_queue_entry ORDER BY value`),
			channels: await database.rows(sql`SELECT id FROM channel ORDER BY id`),
		});
		const clear = async () => {
			for (const table of ["download", "runtime_queue_entry", "channel"])
				await database.rows(sql.raw(`DELETE FROM ${table}`));
		};
		expect(await add(canonical)).toBe(1);
		const canonicalFirst = await everything();
		expect(canonicalFirst.rows).toMatchObject([{ id: z(EPISODE), channel_id: z(FRONTAL) }]);
		expect(await add(alias)).toBe(0);
		expect(await everything()).toEqual(canonicalFirst);
		expect(await add(alias, { autoStart: true })).toBe(0);
		expect((await everything()).rows).toMatchObject([
			{ id: z(EPISODE), status: "pending", metadata: { auto_start: true } },
		]);

		await clear();
		expect(await add(alias)).toBe(1);
		const aliasFirst = await everything();
		expect(aliasFirst.rows).toMatchObject([{ id: z(EPISODE), channel_id: z(FRONTAL) }]);
		expect(await add(canonical)).toBe(0);
		expect(await add(alias)).toBe(0);
		expect(await everything()).toEqual(aliasFirst);

		await database.rows(sql`UPDATE download SET status = 'ignore' WHERE id = ${z(EPISODE)}`);
		const ignored = await everything();
		expect(await add(alias)).toBe(0);
		expect(await everything()).toEqual(ignored);

		await database.rows(sql`DELETE FROM download WHERE id = ${z(EPISODE)}`);
		await database.rows(sql`DELETE FROM runtime_queue_entry`);
		await database.rows(sql`
			INSERT INTO video (id, source, title, description, published, last_refresh, video_type, active, duration,
				media_url, media_size, tags, metadata, channel_id, podcast)
			VALUES (${z(EPISODE)}, 'zdf', ${EPISODE}, '', '2025-10-21T00:00:00Z', 0, 'videos', true, 60,
				'episode.mp4', 123, '[]', '{"streams": []}'::jsonb, ${z(FRONTAL)}, false)
		`);
		const archived = await everything();
		expect(await add(alias)).toBe(0);
		expect(await everything()).toEqual(archived);
	});

	it("reads stored IDs that could name a show or an episode by what holds them, or by asking ZDF", async () => {
		expect(await add(`${WEB}/shows/${HEUTE_SHOW}`, { flat: true })).toBe(33);
		expect(await parseLinks(`${z(HEUTE_SHOW)} ${z(JANUARY)}`, noLookup, knownKind(database))).toMatchObject([
			{ type: "channel", url: z(HEUTE_SHOW) },
			{ type: "video", url: z(JANUARY) },
		]);
		// A show's slug is no episode: ZDF answers as it does for any unknown one.
		const noEpisode = () => Response.json(answers[episodeKey("no-such-item-100")]?.body);
		vi.stubGlobal("fetch", recorded({ [episodeKey(FRONTAL)]: noEpisode }));
		try {
			const resolveKind = resolveKindThrough(knownKind(database));
			expect(await parseLinks(`${z(FRONTAL)} ${z(FILM)}`, noLookup, resolveKind)).toMatchObject([
				{ type: "channel", url: z(FRONTAL) },
				{ type: "video", url: z(FILM) },
			]);
			await expect(parseLinks(z("no-such-item-100"), noLookup, resolveKind)).rejects.toThrow(
				new UrlParseError("ZDF Mediathek has no show or episode no-such-item-100"),
			);
		} finally {
			vi.unstubAllGlobals();
		}
		// A queued show ID is listed, not looked up as an episode.
		await database.rows(sql`DELETE FROM download`);
		await database.rows(sql`DELETE FROM runtime_queue_entry`);
		expect(await add(z(HEUTE_SHOW), { flat: true, resolveKind: knownKind(database) })).toBe(33);
	});

	it("keeps ZDF queue rows out of every download run, as its source cannot be downloaded yet", async () => {
		expect(downloadingSources()).not.toContain("zdf");
		expect(await add(`${WEB}/video/${JANUARY}`, { autoStart: true })).toBe(1);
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
		const scheduled = (await runVideoCounts(database, now)).scheduled;
		for (const autoOnly of [true, false]) {
			await database.rows(sql`DELETE FROM task_run_video`);
			await database.rows(sql`DELETE FROM task_run`);
			await database.rows(sql`
				INSERT INTO task_run (task_id, name, status, interruptions, data)
				VALUES ('run', 'download_pending', 'STARTED', 0, ${JSON.stringify({ auto_only: autoOnly })}::jsonb)
			`);
			await claimRunVideos(database, "run", { autoOnly }, { now, resumed: false });
			expect(await database.rows(sql`SELECT task_id, video_id FROM task_run_video`)).toEqual([
				{ task_id: "run", video_id: "jNQXAC9IVRw" },
			]);
		}
		expect(scheduled).toBe(1);
		// The ZDF row stays where it is.
		expect(await queued()).toMatchObject([
			{ id: "jNQXAC9IVRw" },
			{ id: z(JANUARY), metadata: expect.objectContaining({ auto_start: true }) },
		]);
	});

	it("refuses subscriptions to ZDF channels before changing anything, on the routes and in the worker", async () => {
		vi.stubGlobal("fetch", recorded());
		try {
			expect(await add(`${WEB}/video/dokus/${FILM_COLLECTION}/${FILM}`)).toBe(1);
			expect(await add(`${WEB}/shows/${HEUTE_SHOW}`, { flat: true })).toBe(33);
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
			await expect(changeChannelSubscribe(subscribeDeps, BROADCASTER, true)).rejects.toThrow(SubscriptionRefusedError);
			await expect(changeChannelSubscribe(subscribeDeps, z(HEUTE_SHOW), true)).rejects.toThrow(
				SubscriptionRefusedError,
			);
			const userId = await insertAccount(database.db, {
				username: "admin",
				isStaff: true,
				isSuperuser: true,
				passwordHash: null,
			});
			const authenticate: Authenticate = async () => ({ userId, isAdmin: true });
			const enqueued: string[] = [];
			const app = createApp({
				build: { version: "local", revision: "unknown" },
				start: "s1",
				authenticate,
				channels: { database, mediaDir: storage.mediaDir },
				subscriptions: {
					database,
					enqueue: async (name) => {
						enqueued.push(name);
						return "task";
					},
					timeZone: "UTC",
					indexChannel: subscribeDeps.indexChannel,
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
			const broadcaster = /^The ZDF broadcaster channel only collects/;
			const show = "Subscriptions to ZDF Mediathek shows are not available yet.";
			const showLink = `${WEB}/shows/${HEUTE_SHOW}`;
			const episodeLink = `${WEB}/video/shows/${HEUTE_SHOW}/${JANUARY}`;
			const filmLink = `${WEB}/video/dokus/${FILM_COLLECTION}/${FILM}`;
			expect(await refusal(await post(`/api/channel/${BROADCASTER}/`, { channel_subscribed: true }))).toMatch(
				broadcaster,
			);
			expect(await refusal(await post(`/api/channel/${z(HEUTE_SHOW)}/`, { channel_subscribed: true }))).toBe(show);
			const listed = (data: unknown[]) => post("/api/channel/", { data });
			expect(await refusal(await listed([{ channel_id: showLink, channel_subscribed: true }]))).toBe(show);
			// An episode's or film's link subscribes the channel its page names, so it is refused too.
			expect(await refusal(await listed([{ channel_id: episodeLink, channel_subscribed: true }]))).toBe(show);
			expect(await refusal(await listed([{ channel_id: filmLink, channel_subscribed: true }]))).toMatch(broadcaster);
			// A mixed request: the YouTube channel is neither unsubscribed nor queued for subscribing.
			const mixed = [
				{ channel_id: YT_CHANNEL, channel_subscribed: false },
				{ channel_id: YT_OTHER, channel_subscribed: true },
				{ channel_id: `${YT_OTHER} ${showLink}`, channel_subscribed: true },
			];
			expect(await refusal(await listed(mixed))).toBe(show);
			expect(enqueued).toEqual([]);
			expect(await subscriptions()).toEqual(before);
			// The worker path refuses the whole input before subscribing anything in it.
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
			await expect(worker(`${YT_OTHER} ${showLink}`)).rejects.toThrow(new SubscriptionRefusedError(show));
			await expect(worker(`${YT_OTHER} ${episodeLink}`)).rejects.toThrow(show);
			await expect(worker(`${YT_OTHER} ${BROADCASTER}`)).rejects.toThrow(broadcaster);
			await expect(worker(`${YT_OTHER} ${z(FILM)}`)).rejects.toThrow(broadcaster);
			expect(await subscriptions()).toEqual(before);
			// Following stays possible.
			for (const id of [BROADCASTER, z(HEUTE_SHOW)]) {
				const followed = await app.request(`/api/channel/${id}/follow/`, { method: "POST" });
				expect(await followed.json()).toEqual({ channel_id: id, channel_followed: true });
			}
		} finally {
			vi.unstubAllGlobals();
		}
	});
});

describe("ZDF artwork", () => {
	it("names no artwork elsewhere than ZDF's origins", async () => {
		const fetch = recorded({
			[collectionKey(HEUTE_SHOW)]: edited(collectionKey(HEUTE_SHOW), (body) => {
				const layouts = (item(body).imageWithoutLogo as Body).layouts as Body;
				layouts.dim1200X1200 = "https://example.com/assets/show~1200x1200";
				layouts.dim1920X1080 = "http://www.zdf.de/assets/show~1920x1080";
				return body;
			}),
			[episodeKey(JANUARY)]: edited(episodeKey(JANUARY), (body) => {
				((item(body).teaser as Body).imageWithoutLogo as Body).layouts = {
					dim1920X1080: "https://www.zdf.de.example.com/assets/episode",
				};
				return body;
			}),
		});
		const catalog = createZdfCatalog(createZdfClient({ fetch, now: clock }));
		const channel = await catalog.channel(z(HEUTE_SHOW));
		expect(channel).not.toHaveProperty("channel_thumb_url");
		expect(channel).not.toHaveProperty("channel_tvart_url");
		expect(channel?.channel_banner_url).toMatch(/^https:\/\/www\.zdf\.de\/assets\//);
		expect((await catalog.video(z(JANUARY))).info.thumbnail).toBeNull();
		expect(zdf.artworkOrigins).toEqual(["https://www.zdf.de", "https://epg-image.zdf.de"]);
	});
});
