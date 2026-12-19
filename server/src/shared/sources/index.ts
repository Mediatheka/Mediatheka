import { split } from "../lib/python.ts";
import { type ParsedUrl, type ResolveChannel, UrlParseError, urlparse } from "../lib/url-parser.ts";
import type { ChannelListing, Source } from "./source.ts";
import { youtube } from "./youtube/index.ts";

// The registry of sources and the one place that maps a stored ID to its source. A YouTube ID never holds a dot,
// so every other source stores "<name>.<native id>": IDs of two sources cannot collide, existing YouTube rows,
// folders and files keep their names, and an ID stays a single text key in routes such as /api/channel/{id}/.

export type { ChannelListing, Source };
export { youtube };

/** The longest stored channel or video ID; with ".<lang>.vtt" or "_tvart.jpg" it still fits a 255-byte file name. */
export const MAX_ID_LENGTH = 200;

const NAME = /^[a-z][a-z0-9]{0,31}$/;
// One path segment and one file name: no slash, no "." or "..", at most the dot after the source name.
const STORED_ID = /^[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)?$/;
// Django's <slug:...> converter, which the YouTube routes have always used.
const SLUG = "[-a-zA-Z0-9_]+";

const sources = new Map<string, Source>([[youtube.name, youtube]]);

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

/**
 * Parses every word of an add-to-queue or subscribe input; one invalid word fails the whole string, as in Django. A
 * link goes to the source that recognises its host, a bare word to the source of the stored ID it would be.
 */
export async function parseLinks(input: string, resolveChannel: ResolveChannel): Promise<ParsedUrl[]> {
	const ids: ParsedUrl[] = [];
	for (const word of split(input)) {
		const link = urlparse(word);
		const source = link.netloc
			? [...sources.values()].find((candidate) => candidate.recognises(link))
			: (sourceOfId(word) ?? youtube);
		if (!source) throw new UrlParseError(`invalid domain: ${link.netloc}`);
		ids.push(await source.parseLink(word, link, resolveChannel));
	}
	return ids;
}
