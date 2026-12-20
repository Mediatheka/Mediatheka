import { split } from "../lib/python.ts";
import { type ParsedUrl, type ResolveChannel, type ResolveKind, UrlParseError, urlparse } from "../lib/url-parser.ts";
import { ard } from "./ard/index.ts";
import { MAX_ID_LENGTH, STORED_ID, toNativeId, toStoredId } from "./ids.ts";
import type {
	Catalog,
	CatalogChannel,
	CatalogDownload,
	CatalogListing,
	CatalogVideo,
	ChannelListing,
	DownloadRefusal,
	Source,
} from "./source.ts";
import { youtube } from "./youtube/index.ts";

// The registry of sources and the one place that maps a stored ID to its source. A YouTube ID never holds a dot,
// so every other source stores "<name>.<native id>": IDs of two sources cannot collide, existing YouTube rows,
// folders and files keep their names, and an ID stays a single text key in routes such as /api/channel/{id}/.

export { CatalogError, FINAL_REFUSALS } from "./source.ts";
export type {
	Catalog,
	CatalogChannel,
	CatalogDownload,
	CatalogListing,
	CatalogVideo,
	ChannelListing,
	DownloadRefusal,
	Source,
};
export { ard, MAX_ID_LENGTH, toNativeId, youtube };

const NAME = /^[a-z][a-z0-9]{0,31}$/;
// Django's <slug:...> converter, which the YouTube routes have always used.
const SLUG = "[-a-zA-Z0-9_]+";

const sources = new Map<string, Source>([
	[youtube.name, youtube],
	[ard.name, ard],
]);

/** Adds a source; returns its removal, for tests. Throws on a malformed or taken name. */
export function registerSource(source: Source): () => void {
	if (!NAME.test(source.name) || sources.has(source.name)) {
		throw new Error(`source name ${JSON.stringify(source.name)} is malformed or taken`);
	}
	sources.set(source.name, source);
	return () => {
		sources.delete(source.name);
	};
}

/** The source of a stored ID: YouTube without a dot, otherwise the source its prefix names; null for none. */
export function sourceOfId(id: string): Source | null {
	const dot = id.indexOf(".");
	if (dot < 0) return youtube;
	const source = sources.get(id.slice(0, dot));
	return source && source !== youtube ? source : null;
}

function requireSource(id: string): Source {
	const source = sourceOfId(id);
	if (!source) throw new Error(`no source stores the ID ${JSON.stringify(id)}`);
	return source;
}

/** The name stored in the source column of a row with this ID; throws for an ID no source stores. */
export function sourceName(id: string): string {
	return requireSource(id).name;
}

function wellFormed(id: string): boolean {
	return id.length <= MAX_ID_LENGTH && STORED_ID.test(id);
}

/** Whether a stored ID is a channel ID of its source, and so also safe as a path segment. */
export function isChannelId(id: string): boolean {
	const source = sourceOfId(id);
	return source !== null && wellFormed(id) && source.isChannelId(id);
}

/** Whether a stored ID is a video ID of its source, and so also safe as a path segment. */
export function isVideoId(id: string): boolean {
	const source = sourceOfId(id);
	return source !== null && wellFormed(id) && source.isVideoId(id);
}

export function channelUrl(channelId: string, listing?: ChannelListing): string {
	return requireSource(channelId).channelUrl(channelId, listing);
}

export function videoUrl(videoId: string): string {
	return requireSource(videoId).videoUrl(videoId);
}

export function channelListings(channelId: string): readonly ChannelListing[] {
	return requireSource(channelId).listings;
}

/** The catalog that lists and extracts the source of this ID, or null when yt-dlp does. */
export function catalogOf(id: string): Catalog | null {
	return sourceOfId(id)?.catalog ?? null;
}

/** The stored ID of a native ID that a listing or extraction of this stored ID's source returned. */
export function storedIdFrom(of: string, nativeId: string): string {
	return toStoredId(sourceName(of), nativeId);
}

/** Why the channel cannot be subscribed, or null when it can. */
export function subscriptionRefusal(channelId: string): string | null {
	return sourceOfId(channelId)?.subscriptionRefusal?.(channelId) ?? null;
}

const noLookup: ResolveChannel = async () => {
	throw new UrlParseError("no channel lookups here");
};

/**
 * Why one word of a subscribe input cannot be subscribed, before anything is looked up or changed: a stored ID or a
 * link of a source that refuses it. Null when the source has no objection; a word that does not parse is left to the
 * parse that follows.
 */
export async function subscriptionRefusalOf(word: string): Promise<string | null> {
	const link = urlparse(word);
	const source = link.netloc ? [...sources.values()].find((candidate) => candidate.recognises(link)) : sourceOfId(word);
	if (!source?.subscriptionRefusal) return null;
	if (!link.netloc) return source.subscriptionRefusal(word);
	try {
		return source.subscriptionRefusal((await source.parseLink(word, link, noLookup)).url);
	} catch (error) {
		if (error instanceof UrlParseError) return null;
		throw error;
	}
}

/** The names of the sources the downloader fetches videos of. */
export function downloadingSources(): string[] {
	return [...sources.values()].filter((source) => source.downloads).map((source) => source.name);
}

/** Whether yt-dlp's requests for this ID carry the YouTube session (cookies, PO token, bot check). */
export function ytdlpSessionOf(id: string): boolean {
	return sourceOfId(id)?.ytdlpSession ?? false;
}

/** Whether SponsorBlock may be asked about this video: only the IDs of a source it knows ever reach it. */
export function sponsorBlockKnows(videoId: string): boolean {
	return sourceOfId(videoId)?.sponsorBlock ?? false;
}

/** What yt-dlp downloads a video from. */
export function downloadTargetOf(videoId: string): string {
	const source = requireSource(videoId);
	return source.downloadTarget ? source.downloadTarget(videoId) : source.videoUrl(videoId);
}

/**
 * The sources whose videos yt-dlp describes in the archive's IDs, which are all without a catalog: yt-dlp's
 * answer about another source's video names it by another ID, so checks that compare it say nothing.
 */
export function ytdlpDescribedSources(): string[] {
	return [...sources.values()].filter((source) => !source.catalog).map((source) => source.name);
}

/** The origins artwork of this ID's source may come from, or null when the source does not limit them. */
export function artworkOriginsOf(id: string): readonly string[] | null {
	return sourceOfId(id)?.artworkOrigins ?? null;
}

/** A kind resolver that asks the ID's source when the known rows do not say. */
export function resolveKindThrough(known: ResolveKind): ResolveKind {
	return async (id) => (await known(id)) ?? (await catalogOf(id)?.kindOf(id)) ?? null;
}

/** A video and its channel come from one source; a queue row may name no channel yet (""). */
export function requireSameSource(videoId: string, channelId: string): void {
	if (channelId === "" || sourceName(videoId) === sourceName(channelId)) return;
	throw new Error(`video ${videoId} and channel ${channelId} belong to different sources`);
}

/** The video ID a page link of any source names, or null. */
export function videoIdOfUrl(url: string): string | null {
	for (const source of sources.values()) {
		const id = source.videoIdOfUrl(url);
		if (id !== null) return id;
	}
	return null;
}

/** The route pattern of a stored ID: Django's slug, after the name of any source but YouTube. */
export function idPattern(): string {
	const prefixes = [...sources.keys()].filter((name) => name !== youtube.name);
	return prefixes.length ? `(?:(?:${prefixes.join("|")})\\.)?${SLUG}` : SLUG;
}

/** A word shaped like a stored ID of a source that does not exist is refused here, not later in a job. */
function refuseUnknownPrefix(word: string): void {
	const dot = word.indexOf(".");
	if (dot < 0 || !STORED_ID.test(word) || sourceOfId(word)) return;
	const prefix = word.slice(0, dot);
	if (NAME.test(prefix)) throw new UrlParseError(`no source stores IDs starting with "${prefix}.": ${word}`);
}

/**
 * Parses every word of an add-to-queue or subscribe input; one invalid word fails the whole string, as in Django. A
 * link goes to the source that recognises its host, a bare word to the source of the stored ID it would be. A stored
 * ID that does not show whether it names a channel or a video is settled by resolveKind, which callers with a
 * channel or video context, or with database rows, give.
 */
export async function parseLinks(
	input: string,
	resolveChannel: ResolveChannel,
	resolveKind?: ResolveKind,
): Promise<ParsedUrl[]> {
	const ids: ParsedUrl[] = [];
	for (const word of split(input)) {
		const link = urlparse(word);
		if (!link.netloc) refuseUnknownPrefix(word);
		const source = link.netloc
			? [...sources.values()].find((candidate) => candidate.recognises(link))
			: (sourceOfId(word) ?? youtube);
		if (!source) throw new UrlParseError(`invalid domain: ${link.netloc}`);
		const parsed = await source.parseLink(word, link, resolveChannel, resolveKind);
		// A source's link may carry an ID of another source in its place, as a short video link to "ard.0123456" would.
		if (sourceOfId(parsed.url) !== source) throw new UrlParseError(`not a ${source.name} ID: ${parsed.url}`);
		ids.push(parsed);
	}
	return ids;
}
