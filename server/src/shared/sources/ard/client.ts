import { z } from "zod";
import { fetchPinned, type Pin, type PinnedFetch, PinnedFetchError } from "../../lib/pinned-fetch.ts";
import { CatalogError } from "../source.ts";

// The public JSON API behind ardmediathek.de (no key, no login). Requests stay on its origin, answers are read up
// to a bound and checked against the fields read here before they are used; IDs in them are native ones. An answer
// that lacks what a complete one has fails: nothing is imported from part of a show.

export const ORIGIN = "https://api.ardmediathek.de";
export const API = `${ORIGIN}/page-gateway`;
export const PAGE_SIZE = 48;
const PIN: Pin = {
	origins: [ORIGIN],
	maxBytes: 8 * 1024 * 1024,
	timeoutMs: 15_000,
	headers: { accept: "application/json" },
};
// Bounds independent of what the service says, so a listing that never ends still does.
export const MAX_PAGES = 100;
export const MAX_EPISODES = 2_000;

export type Fetch = PinnedFetch;

/** The shape of a native ID: base64url, as every ID in the recorded answers is. */
export const NATIVE_ID = /^[A-Za-z0-9_-]+$/;

const text = z.string().trim().min(1);
const image = z.object({ src: z.string() });
const publicationService = z.object({
	id: z.string().regex(NATIVE_ID),
	name: text,
	partner: z.string().nullish(),
	logo: image.nullish(),
});
export type PublicationService = z.infer<typeof publicationService>;

const grouping = z.object({
	id: z.string(),
	title: text,
	synopsis: z.string().nullish(),
	coreAssetType: text,
	image: image.nullish(),
	images: z.record(z.string(), image.nullish()).nullish(),
	heroImage: image.nullish(),
	publicationService,
	widgets: z.array(
		z.object({ type: z.string().nullish(), links: z.object({ self: z.object({ href: z.string() }) }).nullish() }),
	),
});
export type Grouping = z.infer<typeof grouping>;

const teaser = z.object({
	id: z.string(),
	longTitle: z.string().nullish(),
	mediumTitle: z.string().nullish(),
	shortTitle: z.string().nullish(),
	broadcastedOn: z.string().nullish(),
	duration: z.number().nonnegative().nullish(),
	availableTo: z.string().nullish(),
	coreAssetType: text,
	show: z.object({ id: z.string().nullish(), coreAssetType: z.string().nullish() }).nullish(),
	publicationService: publicationService.nullish(),
	images: z.record(z.string(), image.nullish()).nullish(),
});
export type Teaser = z.infer<typeof teaser>;

const assetPage = z.object({
	teasers: z.array(teaser),
	pagination: z.object({
		pageNumber: z.number().int().nonnegative(),
		pageSize: z.number().int().positive(),
		totalElements: z.number().int().nonnegative(),
	}),
});

const player = z.object({
	id: z.string(),
	title: text,
	synopsis: z.string().nullish(),
	broadcastedOn: z.string().nullish(),
	availableTo: z.string().nullish(),
	image: image.nullish(),
	// A one-off film is told apart only by its show's type, so an episode without show data is incomplete.
	show: z.object({ id: z.string().regex(NATIVE_ID), title: text, coreAssetType: text, image: image.nullish() }),
	publicationService: publicationService.nullish(),
	// What keeps an episode from being played: an age rating shown only at night or to verified accounts, an
	// offer limited to Germany. A missing flag is no restriction.
	geoblocked: z.boolean().nullish(),
	blockedByFsk: z.boolean().nullish(),
	blockedByLoginOnly: z.boolean().nullish(),
	loginOnlyUntil: z.string().nullish(),
	loginOnlyAfter: z.string().nullish(),
	maturityContentRating: z.string().nullish(),
	mediaCollection: z
		.object({
			embedded: z
				.object({
					meta: z.object({ durationSeconds: z.number().nonnegative().nullish() }).nullish(),
					isGeoBlocked: z.boolean().nullish(),
				})
				.nullish(),
		})
		.nullish(),
});
/**
 * An episode's page: its player, and the numeric content ID ARD's statistics name it by, which yt-dlp reports as
 * the ID of what it downloaded (null when the page carries none).
 */
export type Player = z.infer<typeof player> & { contentId: number | null };
const item = z.object({
	widgets: z.array(z.unknown()).min(1),
	tracking: z
		.object({ atiCustomVars: z.object({ contentId: z.number().int().positive().nullish() }).nullish() })
		.nullish(),
});

/** The query flags of one listing (a show's widget): season and variant. */
export type ListingQuery = URLSearchParams;

export type ArdClient = Readonly<{
	/** The show with its listings, one per season and variant; fails when ARD answers for another show. */
	grouping(showId: string): Promise<Grouping>;
	/** One episode, with its show and broadcaster; fails when ARD answers for another episode. */
	item(videoId: string): Promise<Player>;
	/** Every teaser of one listing of a show, page after page, or a failure when the pages do not add up to it. */
	listing(showId: string, query: ListingQuery): Promise<Teaser[]>;
	/**
	 * The same listing one page at a time from page from, each checked as it arrives; a reader may stop early. Read
	 * to the end it fails where listing fails.
	 */
	pages(showId: string, query: ListingQuery, from?: number): AsyncGenerator<ListingPage, void, undefined>;
}>;

/** One page of a listing: its number, its teasers and whether it is the listing's last. */
export type ListingPage = Readonly<{ page: number; teasers: Teaser[]; last: boolean }>;

function incomplete(what: string, detail = "an unexpected answer"): CatalogError {
	return new CatalogError(`ARD Mediathek sent ${detail} for ${what}`, "incomplete");
}

async function answer<T>(fetch: Fetch, pin: Pin, url: string, schema: z.ZodType<T>, what: string): Promise<T> {
	let found: Awaited<ReturnType<typeof fetchPinned>>;
	try {
		found = await fetchPinned(fetch, url, pin);
	} catch (error) {
		if (!(error instanceof PinnedFetchError)) throw error;
		if (error.reason === "origin" || error.reason === "redirect") {
			throw new CatalogError(`ARD Mediathek sent the request for ${what} to another site`, "http");
		}
		if (error.reason === "too_large") throw incomplete(what, "an answer too large to read");
		if (error.reason === "timeout") {
			throw new CatalogError(`ARD Mediathek did not answer in time for ${what}`, "network");
		}
		throw new CatalogError(`ARD Mediathek could not be reached for ${what}`, "network");
	}
	// 404 is what ARD answers for an episode that left the Mediathek; 410 says the same.
	if (found.status === 404 || found.status === 410)
		throw new CatalogError(`ARD Mediathek has no ${what}`, "unavailable");
	if (!found.body) throw new CatalogError(`ARD Mediathek answered HTTP ${found.status} for ${what}`, "http");
	let body: unknown;
	try {
		body = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(found.body));
	} catch {
		throw incomplete(what, "no JSON");
	}
	const parsed = schema.safeParse(body);
	if (!parsed.success) throw incomplete(what);
	return parsed.data;
}

const segment = encodeURIComponent;

export function createArdClient({
	fetch,
	pageSize = PAGE_SIZE,
	limits = {},
}: {
	fetch: Fetch;
	pageSize?: number;
	/** Tighter bounds than the defaults, for tests. */
	limits?: Partial<Pick<Pin, "maxBytes" | "timeoutMs">>;
}): ArdClient {
	const pin: Pin = { ...PIN, ...limits };
	async function* pages(showId: string, query: ListingQuery, from = 0): AsyncGenerator<ListingPage, void, undefined> {
		const what = `the episodes of show ${showId}`;
		let read = 0;
		const seen = new Set<string>();
		const params = new URLSearchParams(query);
		let size = pageSize;
		let total: number | null = null;
		if (!Number.isInteger(from) || from < 0) throw new RangeError(`no page ${from}`);
		for (let page = from; ; page += 1) {
			if (page >= MAX_PAGES) throw incomplete(what, `more than ${MAX_PAGES} pages`);
			params.set("pageNumber", String(page));
			params.set("pageSize", String(size));
			const found = await answer(fetch, pin, `${API}/widgets/ard/asset/${segment(showId)}?${params}`, assetPage, what);
			const { pagination } = found;
			if (pagination.pageNumber !== page) throw incomplete(what, `page ${pagination.pageNumber} instead of ${page}`);
			if (total === null) {
				total = pagination.totalElements;
				if (total > MAX_EPISODES) throw incomplete(what, `more than ${MAX_EPISODES} episodes`);
				// The service may serve fewer per page than asked; later pages are asked and counted at its size.
				size = pagination.pageSize;
				// A read from a later page counts the pages before it as read.
				read = from * size;
				// A listing that shrank since its pages were counted ends before the page asked.
				if (from > 0 && read >= total) {
					if (found.teasers.length) throw incomplete(what, `episodes after the ${total} it counts`);
					yield { page, teasers: [], last: true };
					return;
				}
			} else if (pagination.totalElements !== total || pagination.pageSize !== size) {
				throw incomplete(what, "pages that do not belong to one listing");
			}
			if (found.teasers.length > size) throw incomplete(what, "a page longer than its page size");
			for (const listed of found.teasers) {
				if (seen.has(listed.id)) throw incomplete(what, `episode ${listed.id} twice`);
				seen.add(listed.id);
			}
			read += found.teasers.length;
			if (read > total) throw incomplete(what, "more episodes than it counts");
			// Every page before the last is full; a short or empty one means episodes are missing.
			if (read < total && found.teasers.length < size) {
				throw incomplete(what, `${read} of the ${total} episodes it counts`);
			}
			yield { page, teasers: found.teasers, last: read === total };
			if (read === total) return;
		}
	}
	return {
		async grouping(showId) {
			const what = `show ${showId}`;
			const found = await answer(
				fetch,
				pin,
				`${API}/pages/ard/grouping/${segment(showId)}?seasoned=true&embedded=true`,
				grouping,
				what,
			);
			// No alias was ever seen; an answer for another show must not be stored under the asked ID.
			if (found.id !== showId) throw incomplete(what, `show ${found.id}`);
			return found;
		},
		async item(videoId) {
			const what = `episode ${videoId}`;
			const found = await answer(
				fetch,
				pin,
				`${API}/pages/ard/item/${segment(videoId)}?embedded=true&mcV6=true`,
				item,
				what,
			);
			const parsed = player.safeParse(found.widgets[0]);
			if (!parsed.success) throw incomplete(what);
			if (parsed.data.id !== videoId) throw incomplete(what, `episode ${parsed.data.id}`);
			return { ...parsed.data, contentId: found.tracking?.atiCustomVars?.contentId ?? null };
		},
		async listing(showId, query) {
			const teasers: Teaser[] = [];
			for await (const page of pages(showId, query)) teasers.push(...page.teasers);
			return teasers;
		},
		pages,
	};
}
