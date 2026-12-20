import { z } from "zod";
import { fetchPinned, type Pin, type PinnedFetch, PinnedFetchError } from "../../lib/pinned-fetch.ts";
import { CatalogError } from "../source.ts";

// The GraphQL API behind zdf.de, the one yt-dlp's ZDF extractors read too. It wants a bearer token, which ZDF
// hands out without login or key from the token endpoint its own apps use; the token is kept until shortly before
// the end it names. Requests stay on these two origins, answers are read up to a bound and checked against the
// fields read here before they are used. An answer that lacks what a complete one has fails: nothing is imported
// from part of a show.

export const API_ORIGIN = "https://api.zdf.de";
export const TOKEN_ORIGIN = "https://zdf-prod-futura.zdf.de";
export const GRAPHQL = `${API_ORIGIN}/graphql`;
export const TOKEN_URL = `${TOKEN_ORIGIN}/mediathekV2/token`;
// The largest page the API serves; it refuses a larger one.
export const PAGE_SIZE = 100;
// Bounds independent of what the service says, so a listing that never ends still does.
export const MAX_SEASONS = 100;
export const MAX_PAGES = 100;
export const MAX_EPISODES = 2_000;
// A token is renewed this long before the end it names, so no request goes out with one about to lapse.
const TOKEN_MARGIN_SECONDS = 300;
const LIMITS = { maxBytes: 8 * 1024 * 1024, timeoutMs: 15_000 };
// One pin per origin: the token is fetched from its origin, and sent along only to the API's, which no redirect
// leaves.
const API_PIN: Pin = { origins: [API_ORIGIN], ...LIMITS, headers: { accept: "application/json" } };
const TOKEN_PIN: Pin = { origins: [TOKEN_ORIGIN], ...LIMITS, headers: { accept: "application/json" } };

export type Fetch = PinnedFetch;

/** A ZDF canonical: lowercase words of letters and digits joined by hyphens, as every recorded one is. */
export const NATIVE_ID = /^[a-z0-9]+(?:-+[a-z0-9]+)*$/;

const text = z.string().trim().min(1);
const canonical = z.string().regex(NATIVE_ID);
const count = z.number().int().nonnegative();
const layouts = z.record(z.string(), z.string().nullish()).nullish();

const video = z.object({
	id: text,
	canonical,
	title: text,
	leadParagraph: z.string().nullish(),
	editorialDate: z.string().nullish(),
	currentMediaType: z.string().nullish(),
	teaser: z.object({ description: z.string().nullish(), imageWithoutLogo: z.object({ layouts }).nullish() }).nullish(),
	episodeInfo: z.object({ seasonNumber: count.nullish(), episodeNumber: count.nullish() }).nullish(),
	availability: z.object({ vod: z.object({ visibleTo: z.string().nullish() }).nullish() }).nullish(),
	// Only video on demand has a duration; a live or scheduled medium has none of these fields.
	currentMedia: z.object({
		nodes: z.array(z.object({ vodMediaType: z.string().nullish(), duration: z.number().nonnegative().nullish() })),
	}),
	// Present in every answer: null says the video belongs to no show, a missing field says nothing.
	smartCollection: z.object({ canonical, title: text, collectionType: text }).nullable(),
});
export type Video = z.infer<typeof video>;

const collection = z.object({
	__typename: text,
	id: text,
	canonical,
	title: text,
	collectionType: text,
	infoText: z.string().nullish(),
	contentOwner: z.object({ title: z.string().nullish() }).nullish(),
	imageWithoutLogo: z.object({ layouts }).nullish(),
	// Only a collection with seasons has them; a film's collection has its one video instead.
	seasons: z
		.object({
			nodes: z.array(z.object({ number: z.number().int(), countEpisodes: count })),
			pageInfo: z.object({ hasNextPage: z.boolean() }),
		})
		.optional(),
	video: video.nullish(),
});
export type Collection = z.infer<typeof collection>;

// Every rendition of an episode on demand has its media template and where it is offered ("NONE" for everywhere).
const playable = video.extend({
	streamingOptions: z.object({ fsk: z.string().nullish() }).nullish(),
	currentMedia: z.object({
		nodes: z.array(
			z.object({
				vodMediaType: z.string().nullish(),
				duration: z.number().nonnegative().nullish(),
				ptmdTemplate: z.string().nullish(),
				geoLocation: z.string().nullish(),
			}),
		),
	}),
});
/** An episode as its download sees it: the video with its media and its age rating. */
export type Playable = z.infer<typeof playable>;

const seasonPage = z.object({
	canonical,
	seasons: z.object({
		nodes: z.array(
			z.object({
				number: z.number().int(),
				countEpisodes: count,
				episodes: z.object({
					nodes: z.array(video),
					pageInfo: z.object({ hasNextPage: z.boolean(), endCursor: z.string().nullish() }),
				}),
			}),
		),
	}),
});

const checkPage = z.object({
	canonical,
	seasons: z.object({
		nodes: z.array(
			z.object({
				number: z.number().int(),
				countEpisodes: count,
				episodes: z.object({ nodes: z.array(video), pageInfo: z.object({ hasNextPage: z.boolean() }) }),
			}),
		),
	}),
});

const token = z.object({ type: z.literal("Bearer"), token: z.string().regex(/^[A-Za-z0-9]+$/), expires: count });

// The queries name only the fields read here. A film's collection holds its video; a show's its seasons.
const VIDEO_FIELDS = `fragment Video on Video {
	id canonical title leadParagraph editorialDate currentMediaType
	teaser { description imageWithoutLogo { layouts { dim1920X1080 } } }
	episodeInfo { seasonNumber episodeNumber }
	availability { vod { visibleTo } }
	currentMedia { nodes { ... on VodMedia { vodMediaType duration } } }
	smartCollection { canonical title collectionType }
}`;
export const QUERIES = {
	Collection: `query Collection($canonical: String!) {
	smartCollectionByCanonical(canonical: $canonical) {
		__typename id canonical title collectionType infoText
		contentOwner { title }
		imageWithoutLogo { layouts { dim1200X1200 dim1920X1080 dim1500X600 } }
		... on ISeriesSmartCollection {
			seasons(first: ${MAX_SEASONS}) { nodes { number countEpisodes } pageInfo { hasNextPage } }
		}
		... on MovieSmartCollection { video { ...Video } }
	}
}
${VIDEO_FIELDS}`,
	Season: `query Season($canonical: String!, $seasonIndex: Int!, $first: Int!, $after: Cursor) {
	smartCollectionByCanonical(canonical: $canonical) {
		canonical
		... on ISeriesSmartCollection {
			seasons(first: 1, offset: $seasonIndex) {
				nodes {
					number countEpisodes
					episodes(first: $first, after: $after) { nodes { ...Video } pageInfo { hasNextPage endCursor } }
				}
			}
		}
	}
}
${VIDEO_FIELDS}`,
	Episode: `query Episode($canonical: String!) { videoByCanonical(canonical: $canonical) { ...Video } }
${VIDEO_FIELDS}`,
	// One page of a season by its place in the season: ZDF lists a season's episodes oldest first, so a check reads
	// its newest episodes from the end.
	SeasonPage: `query SeasonPage($canonical: String!, $seasonIndex: Int!, $first: Int!, $offset: Int!) {
	smartCollectionByCanonical(canonical: $canonical) {
		canonical
		... on ISeriesSmartCollection {
			seasons(first: 1, offset: $seasonIndex) {
				nodes {
					number countEpisodes
					episodes(first: $first, offset: $offset) { nodes { ...Video } pageInfo { hasNextPage } }
				}
			}
		}
	}
}
${VIDEO_FIELDS}`,
	// An episode right before its download: also its renditions' media and where and to whom ZDF offers them.
	Download: `query Download($canonical: String!) {
	videoByCanonical(canonical: $canonical) {
		...Video
		streamingOptions { fsk }
		currentMedia { nodes { ptmdTemplate ... on VodMedia { vodMediaType geoLocation } } }
	}
}
${VIDEO_FIELDS}`,
} as const;
export type Operation = keyof typeof QUERIES;

/** The GET URL of one query, the way the API takes it: its text, operation name and variables as parameters. */
export function queryUrl(operation: Operation, variables: Record<string, unknown>): string {
	const params = new URLSearchParams({
		operationName: operation,
		query: QUERIES[operation].replace(/\s+/g, " "),
		variables: JSON.stringify(variables),
	});
	return `${GRAPHQL}?${params}`;
}

/** One listed season of a show: its number and how many episodes it counts. */
export type Season = Readonly<{ index: number; number: number; countEpisodes: number }>;

export type ZdfClient = Readonly<{
	/** A show's or film's collection; an alias resolves to its canonical one, any other answer fails. */
	collection(canonical: string): Promise<Collection>;
	/** Every video of one season of a show (canonical), page after page, or a failure when they do not add up. */
	season(canonical: string, season: Season): Promise<Video[]>;
	/** One episode or film; an alias resolves to its canonical one, any other answer fails. */
	video(canonical: string): Promise<Video>;
	/**
	 * One page of a season of a show (canonical) for a check, counted from the season's newest end: page 0 holds its
	 * newest episodes. last says that no older page follows. Fails when the page does not belong to the season counted.
	 */
	seasonPage(canonical: string, season: Season, page: number): Promise<{ videos: Video[]; last: boolean }>;
	/** One episode or film with its media, as video() resolves it. */
	playable(canonical: string): Promise<Playable>;
}>;

function incomplete(what: string, detail = "an unexpected answer"): CatalogError {
	return new CatalogError(`ZDF Mediathek sent ${detail} for ${what}`, "incomplete");
}

/** A bounded, pinned read of JSON; null for a 403, which is what the API answers for a lapsed token. */
async function readJson(fetch: Fetch, pin: Pin, url: string, what: string): Promise<unknown | null> {
	let found: Awaited<ReturnType<typeof fetchPinned>>;
	try {
		found = await fetchPinned(fetch, url, pin);
	} catch (error) {
		if (!(error instanceof PinnedFetchError)) throw error;
		if (error.reason === "origin" || error.reason === "redirect") {
			throw new CatalogError(`ZDF Mediathek sent the request for ${what} to another site`, "http");
		}
		if (error.reason === "too_large") throw incomplete(what, "an answer too large to read");
		if (error.reason === "timeout") {
			throw new CatalogError(`ZDF Mediathek did not answer in time for ${what}`, "network");
		}
		throw new CatalogError(`ZDF Mediathek could not be reached for ${what}`, "network");
	}
	if (found.status === 403) return null;
	if (!found.body) throw new CatalogError(`ZDF Mediathek answered HTTP ${found.status} for ${what}`, "http");
	try {
		return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(found.body));
	} catch {
		throw incomplete(what, "no JSON");
	}
}

const graphqlAnswer = z.object({
	data: z.record(z.string(), z.unknown()).nullish(),
	errors: z.array(z.unknown()).nullish(),
	extensions: z.object({ $$byIdentifierInfo: z.object({ code: z.string() }).nullish() }).nullish(),
});

export function createZdfClient({
	fetch,
	now = Date.now,
	pageSize = PAGE_SIZE,
	limits = {},
}: {
	fetch: Fetch;
	now?: () => number;
	pageSize?: number;
	/** Tighter bounds than the defaults, for tests. */
	limits?: Partial<Pick<Pin, "maxBytes" | "timeoutMs">>;
}): ZdfClient {
	const pin: Pin = { ...API_PIN, ...limits };
	const tokenPin: Pin = { ...TOKEN_PIN, ...limits };
	let cached: { header: string; until: number } | null = null;
	// Queries that need a token at the same time wait for the same one.
	let renewing: Promise<string> | null = null;

	async function renew(): Promise<string> {
		const what = "an access token";
		const parsed = token.safeParse(await readJson(fetch, tokenPin, TOKEN_URL, what));
		if (!parsed.success) throw incomplete(what);
		cached = { header: `Bearer ${parsed.data.token}`, until: parsed.data.expires - TOKEN_MARGIN_SECONDS };
		return cached.header;
	}

	async function authorization(): Promise<string> {
		if (cached && now() / 1000 < cached.until) return cached.header;
		renewing ??= renew().finally(() => {
			renewing = null;
		});
		return renewing;
	}

	/**
	 * The one field a query asks for, or null when the API says it knows no such item. A refused token is renewed
	 * once; an answer with errors or without the field fails.
	 */
	async function query(operation: Operation, variables: Record<string, unknown>, field: string, what: string) {
		const url = queryUrl(operation, variables);
		for (let attempt = 0; ; attempt += 1) {
			const sent = await authorization();
			const headers = { ...pin.headers, "api-auth": sent, "apollo-require-preflight": "true" };
			const body = await readJson(fetch, { ...pin, headers }, url, what);
			if (body === null) {
				// A refusal that arrives late must not drop a newer token another query fetched meanwhile.
				if (cached?.header === sent) cached = null;
				if (attempt === 0) continue;
				throw new CatalogError(`ZDF Mediathek refused its access token for ${what}`, "http");
			}
			const parsed = graphqlAnswer.safeParse(body);
			if (!parsed.success) throw incomplete(what);
			const { data, errors, extensions } = parsed.data;
			if (errors?.length) throw new CatalogError(`ZDF Mediathek answered with an error for ${what}`, "http");
			if (!data || !(field in data)) throw incomplete(what);
			const found = data[field];
			if (found !== null) return found;
			if (extensions?.$$byIdentifierInfo?.code === "NOT_FOUND") return null;
			throw incomplete(what);
		}
	}

	/**
	 * An item by its canonical: when the API answers with another canonical, that one is asked for too, and only an
	 * answer naming the same item (its internal ID) proves the asked one an alias of it.
	 */
	async function canonicalItem<T extends { id: string; canonical: string }>(
		asked: string,
		lookup: (canonical: string) => Promise<T | null>,
		what: (canonical: string) => string,
	): Promise<T> {
		const found = await lookup(asked);
		if (!found) throw new CatalogError(`ZDF Mediathek has no ${what(asked)}`, "unavailable");
		if (found.canonical === asked) return found;
		const target = await lookup(found.canonical);
		if (!target || target.id !== found.id || target.canonical !== found.canonical) {
			throw incomplete(what(asked), `${found.canonical}, which is not the same item`);
		}
		return target;
	}

	async function collectionOf(asked: string): Promise<Collection | null> {
		const what = `show ${asked}`;
		const found = await query("Collection", { canonical: asked }, "smartCollectionByCanonical", what);
		if (found === null) return null;
		const parsed = collection.safeParse(found);
		if (!parsed.success) throw incomplete(what);
		const seasons = parsed.data.seasons;
		// The bound holds whatever the answer says of further pages.
		if (seasons && (seasons.pageInfo.hasNextPage || seasons.nodes.length > MAX_SEASONS)) {
			throw incomplete(what, `more than ${MAX_SEASONS} seasons`);
		}
		return parsed.data;
	}

	async function videoOf(asked: string): Promise<Video | null> {
		const what = `episode ${asked}`;
		const found = await query("Episode", { canonical: asked }, "videoByCanonical", what);
		if (found === null) return null;
		const parsed = video.safeParse(found);
		if (!parsed.success) throw incomplete(what);
		return parsed.data;
	}

	async function playableOf(asked: string): Promise<Playable | null> {
		const what = `episode ${asked}`;
		const found = await query("Download", { canonical: asked }, "videoByCanonical", what);
		if (found === null) return null;
		const parsed = playable.safeParse(found);
		if (!parsed.success) throw incomplete(what);
		return parsed.data;
	}

	return {
		collection: (asked) => canonicalItem(asked, collectionOf, (id) => `show ${id}`),
		video: (asked) => canonicalItem(asked, videoOf, (id) => `episode ${id}`),
		playable: (asked) => canonicalItem(asked, playableOf, (id) => `episode ${id}`),

		async seasonPage(showId, { index, number, countEpisodes }, page) {
			const what = `season ${number} of show ${showId}`;
			if (countEpisodes > MAX_EPISODES) throw incomplete(what, `more than ${MAX_EPISODES} episodes`);
			const end = countEpisodes - page * pageSize;
			if (end <= 0) return { videos: [], last: true };
			const offset = Math.max(0, end - pageSize);
			const first = end - offset;
			const found = await query(
				"SeasonPage",
				{ canonical: showId, seasonIndex: index, first, offset },
				"smartCollectionByCanonical",
				what,
			);
			if (found === null) throw new CatalogError(`ZDF Mediathek has no show ${showId}`, "unavailable");
			const parsed = checkPage.safeParse(found);
			if (!parsed.success) throw incomplete(what);
			if (parsed.data.canonical !== showId) throw incomplete(what, `show ${parsed.data.canonical}`);
			const [node, ...more] = parsed.data.seasons.nodes;
			if (!node || more.length) throw incomplete(what, "no single season");
			if (node.number !== number) throw incomplete(what, `season ${node.number}`);
			// A season that changed since its show was read moves every page; the next check reads it anew.
			if (node.countEpisodes !== countEpisodes) throw incomplete(what, "pages that do not belong to one listing");
			const videos = node.episodes.nodes;
			if (videos.length !== first) throw incomplete(what, `${videos.length} of the ${first} episodes of a page`);
			if (new Set(videos.map((listed) => listed.canonical)).size !== videos.length) {
				throw incomplete(what, "an episode twice");
			}
			return { videos, last: offset === 0 };
		},

		async season(showId, { index, number, countEpisodes }) {
			const what = `season ${number} of show ${showId}`;
			if (countEpisodes > MAX_EPISODES) throw incomplete(what, `more than ${MAX_EPISODES} episodes`);
			const videos: Video[] = [];
			const seen = new Set<string>();
			const cursors = new Set<string>();
			let after: string | null = null;
			for (let page = 0; ; page += 1) {
				if (page >= MAX_PAGES) throw incomplete(what, `more than ${MAX_PAGES} pages`);
				const found = await query(
					"Season",
					{ canonical: showId, seasonIndex: index, first: pageSize, ...(after === null ? {} : { after }) },
					"smartCollectionByCanonical",
					what,
				);
				if (found === null) throw new CatalogError(`ZDF Mediathek has no show ${showId}`, "unavailable");
				const parsed = seasonPage.safeParse(found);
				if (!parsed.success) throw incomplete(what);
				if (parsed.data.canonical !== showId) throw incomplete(what, `show ${parsed.data.canonical}`);
				const [node, ...more] = parsed.data.seasons.nodes;
				// The seasons are asked for by their place in the show's list; a list that changed names another.
				if (!node || more.length) throw incomplete(what, "no single season");
				if (node.number !== number) throw incomplete(what, `season ${node.number}`);
				if (node.countEpisodes !== countEpisodes) throw incomplete(what, "pages that do not belong to one listing");
				const { nodes, pageInfo } = node.episodes;
				if (nodes.length > pageSize) throw incomplete(what, "a page longer than its page size");
				for (const listed of nodes) {
					if (seen.has(listed.canonical)) throw incomplete(what, `episode ${listed.canonical} twice`);
					seen.add(listed.canonical);
					videos.push(listed);
				}
				if (videos.length > countEpisodes) throw incomplete(what, "more episodes than it counts");
				if (!pageInfo.hasNextPage) break;
				// A page that promises more without saying where it goes on, or that is empty, would never end.
				if (!pageInfo.endCursor || nodes.length === 0) throw incomplete(what, "a page that leads nowhere");
				if (cursors.has(pageInfo.endCursor)) throw incomplete(what, "a page that leads back to an earlier one");
				cursors.add(pageInfo.endCursor);
				after = pageInfo.endCursor;
			}
			if (videos.length < countEpisodes) {
				throw incomplete(what, `${videos.length} of the ${countEpisodes} episodes it counts`);
			}
			return videos;
		},
	};
}
