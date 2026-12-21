import { split } from "../lib/python.ts";
import { type ParsedUrl, type ResolveChannel, type ResolveKind, UrlParseError, urlparse } from "../lib/url-parser.ts";
import { ard } from "./ard/index.ts";
import { isVariantSeasonLink } from "./ard/links.ts";
import { MAX_ID_LENGTH, STORED_ID, toNativeId, toStoredId } from "./ids.ts";
import type {
	Catalog,
	CatalogChannel,
	CatalogDownload,
	CatalogListing,
	CatalogVideo,
	ChannelListing,
	DownloadRefusal,
	ListingCheck,
	ListingCursor,
	ListingOptions,
	Source,
} from "./source.ts";
import { CatalogError } from "./source.ts";
import { youtube } from "./youtube/index.ts";
import { copyOwner, filmsId, internalId, internalIdMessage, playlistId } from "./youtube/library.ts";
import { zdf } from "./zdf/index.ts";

// The registry of sources and the one place that maps a stored ID to its source. A YouTube ID never holds a dot,
// so every other source stores "<name>.<native id>": IDs of two sources cannot collide, existing YouTube rows,
// folders and files keep their names, and an ID stays a single text key in routes such as /api/channel/{id}/.

export { FINAL_REFUSALS, REFUSALS } from "./source.ts";
export type {
	Catalog,
	CatalogChannel,
	CatalogDownload,
	CatalogListing,
	CatalogVideo,
	ChannelListing,
	DownloadRefusal,
	ListingCheck,
	ListingCursor,
	ListingOptions,
	Source,
};
export { ard, CatalogError, MAX_ID_LENGTH, toNativeId, youtube, zdf };

const NAME = /^[a-z][a-z0-9]{0,31}$/;
// Django's <slug:...> converter, which the YouTube routes have always used.
const SLUG = "[-a-zA-Z0-9_]+";

const sources = new Map<string, Source>([
	[youtube.name, youtube],
	[ard.name, ard],
	[zdf.name, zdf],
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

/** The page a person opens for a channel, or null when its source has none for it. */
export function channelPageUrl(channelId: string): string | null {
	if (channelId === filmsId) return null;
	const source = requireSource(channelId);
	return source.channelPageUrl ? source.channelPageUrl(channelId) : source.channelUrl(channelId);
}

/** The names of every source, YouTube first, as the source filter of the lists accepts them. */
export function sourceNames(): string[] {
	return [...sources.keys()];
}

/**
 * The sources a list's ?source= filter names: one source's name, or several separated by commas in any order. The
 * first word that names no source makes the filter invalid; a single unknown name is reported as it always was.
 */
export function sourceFilter(raw: string) {
	return choiceFilter(raw, sourceNames());
}

export function choiceFilter<T extends string>(
	raw: string,
	choices: readonly T[],
): { ok: true; names: T[] } | { ok: false; invalid: string } {
	const names: T[] = [];
	for (const word of raw.split(",")) {
		const name = choices.find((choice) => choice === word);
		if (name === undefined) return { ok: false, invalid: word };
		if (!names.includes(name)) names.push(name);
	}
	return { ok: true, names };
}

export function channelListings(channelId: string): readonly ChannelListing[] {
	if (playlistId(channelId)) return ["videos"];
	if (channelId === filmsId) return [];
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

/** The channel override that names the variants a subscription queues. */
export const VARIANTS_OVERRIDE = "subscriptions_variants";

/** Every variant any source knows, for validating the override before its channel's source is known. */
export function knownVariants(): string[] {
	return [...new Set([...sources.values()].flatMap((source) => source.variants ?? []))];
}

/** The variants a channel's source has, or null for a source without any. */
export function variantsOf(channelId: string): readonly string[] | null {
	return sourceOfId(channelId)?.variants ?? null;
}

/**
 * The variants a subscription of this channel queues: those its override names, else its source's first one. Null
 * for a source without variants, whose listings are taken as they are.
 */
export function subscribedVariants(channelId: string, overrides: Readonly<Record<string, unknown>>): string[] | null {
	const variants = variantsOf(channelId);
	if (!variants?.length) return null;
	const chosen = overrides[VARIANTS_OVERRIDE];
	if (Array.isArray(chosen)) {
		const valid = chosen.filter((name): name is string => typeof name === "string" && variants.includes(name));
		if (valid.length) return valid;
	}
	return [variants[0] as string];
}

/** The variant a subscription of this channel counts an archived video of this variant as (Source.renditionOf). */
export function listedVariant(channelId: string, variant: string): string {
	return sourceOfId(channelId)?.renditionOf?.[variant] ?? variant;
}

/** The channel overrides only this channel's source takes (Source.channelOverrides). */
export function channelOverridesOf(channelId: string): readonly string[] {
	return sourceOfId(channelId)?.channelOverrides ?? [];
}

/** Every channel override only some source takes, for validating one before its channel's source is known. */
export function sourceOverrides(): string[] {
	return [...new Set([...sources.values()].flatMap((source) => source.channelOverrides ?? []))];
}

/** The sources whose catalog answers whether a stored video is still offered. */
export function availabilitySources(): Source[] {
	return [...sources.values()].filter((source) => source.catalog?.availability);
}

const noLookup: ResolveChannel = async () => {
	throw new UrlParseError("no channel lookups here");
};

/** Check the entire input locally before an earlier word can trigger a catalog request. */
export function variantSeasonRefusal(words: string[]): string | null {
	for (const word of words) {
		if (isVariantSeasonLink(word)) {
			return `This link names one variant of one season. Subscribe to the show or use a plain season link, then choose the variants in the show's settings. ${word}`;
		}
	}
	return null;
}

export async function subscriptionRefusalOf(words: string[], resolveKind?: ResolveKind): Promise<string | null> {
	const variant = variantSeasonRefusal(words);
	if (variant) return variant;
	for (const word of words) {
		const refusal = await wordRefusal(word, resolveKind);
		if (refusal) return refusal;
	}
	return null;
}

/**
 * Why one word of a subscribe input cannot be subscribed, before anything is changed: a stored ID or a link of a
 * source that refuses it. A word of a source with a catalog names a channel or a video, as the known rows
 * (resolveKind) or else the catalog say; a video subscribes the channel its page names, which is asked for. Every
 * owner is settled here, so one that cannot be (a page that cannot be read, a word that does not parse) refuses
 * the request instead of letting the rest of it go ahead. Null when the source has no objection.
 */
async function wordRefusal(word: string, resolveKind?: ResolveKind): Promise<string | null> {
	if (internalId(word) && !(playlistId(word) && (await resolveKind?.(word)) === "channel")) return internalIdMessage;
	const link = urlparse(word);
	const source = link.netloc ? [...sources.values()].find((candidate) => candidate.recognises(link)) : sourceOfId(word);
	if (!source?.subscriptionRefusal) return null;
	const catalog = source.catalog;
	if (!catalog && !link.netloc) return source.subscriptionRefusal(word);
	if (!catalog) {
		try {
			return source.subscriptionRefusal((await source.parseLink(word, link, noLookup)).url);
		} catch (error) {
			if (error instanceof UrlParseError) return null;
			throw error;
		}
	}
	try {
		const parsed = await source.parseLink(word, link, noLookup, resolveKindThrough(resolveKind ?? (async () => null)));
		if (parsed.type === "playlist") return null;
		const owner = parsed.type === "video" ? (await catalog.video(parsed.url)).channel.channel_id : parsed.url;
		const refusal = source.subscriptionRefusal(owner);
		if (refusal || (await resolveKind?.(owner)) === "channel") return refusal;
		if (!(await catalog.channel(owner))) return `${word} has no subscribable channel. Nothing was changed.`;
		return null;
	} catch (error) {
		if (!(error instanceof UrlParseError || error instanceof CatalogError)) throw error;
		return `${word} cannot be subscribed now: ${error.message.replace(/\.$/, "")}. Nothing was changed.`;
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
	if (copyOwner(videoId)) return false;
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
		if (internalId(word)) {
			if (word === filmsId || (await resolveKind?.(word)) !== (copyOwner(word) ? "video" : "channel"))
				throw new UrlParseError(internalIdMessage);
			ids.push({ type: copyOwner(word) ? "video" : "channel", url: word, vid_type: "videos" });
			continue;
		}
		const link = urlparse(word);
		if (!link.netloc) refuseUnknownPrefix(word);
		const source = link.netloc
			? [...sources.values()].find((candidate) => candidate.recognises(link))
			: (sourceOfId(word) ?? youtube);
		if (!source) throw new UrlParseError(`invalid domain: ${link.netloc}`);
		const parsed = await source.parseLink(word, link, resolveChannel, resolveKind);
		// A source's link may carry an ID of another source in its place, as a short video link to "ard.0123456" would.
		if (sourceOfId(parsed.url) !== source) throw new UrlParseError(`not a ${source.name} ID: ${parsed.url}`);
		if (internalId(parsed.url)) throw new UrlParseError(internalIdMessage);
		ids.push(parsed);
	}
	return ids;
}
