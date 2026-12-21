import { type ParsedUrl, type ResolveKind, type Split, UrlParseError, urlparse } from "../../lib/url-parser.ts";
import { MAX_ID_LENGTH } from "../ids.ts";
import { CatalogError } from "../source.ts";
import { ARD, isBroadcasterId, looksLikeBroadcasterId, type Variant } from "./catalog.ts";
import { NATIVE_ID } from "./client.ts";

// The ardmediathek.de links the archive takes, all of them here; any other path of the site is refused. An
// optional first segment names a broadcaster's section of the site (/ard/, /daserste/), as older links have it.
//   /sendung/<slug>/<id> and /sendung/<id>          a show
//   /serie/<slug>/staffel-<n>/<id>/<n>              one season of a show
//   /serie/<slug>/staffel-<n>-<suffix>/<id>/<n>/<code>   one variant of a season
//   /video/<show>/<episode>/<broadcaster>/<id>     an episode
//   /video/<id>                                     an episode
// A show or episode ID is the base64 segment; a broadcaster's ID never stands in one of these places.

export const WEB = "https://www.ardmediathek.de";
const HOSTS = new Set(["www.ardmediathek.de", "ardmediathek.de"]);
const SCHEMES = new Set(["http", "https"]);
const SLUG = /^[^/]+$/;
const SECTION = /^[a-z0-9-]+$/;
const SEASON = /^staffel-(\d+)(?:-([a-z0-9-]+))?$/;

type Shape = { kind: "show" | "episode"; season?: number; variant?: Variant; nativeId: string };

export function isArdHost(link: Split): boolean {
	return HOSTS.has(link.netloc.toLowerCase());
}

function refused(word: string): UrlParseError {
	return new UrlParseError(`not an ARD Mediathek show, season or episode link: ${word}`);
}

/** The shape a link's path has, or null for any other path. */
function shapeOf(path: string): Shape | null {
	let segments = path.split("/");
	if (segments[0] !== "") return null;
	segments = segments.slice(1);
	if (segments.at(-1) === "") segments = segments.slice(0, -1);
	if (segments.some((segment) => segment === "")) return null;
	if (segments.length > 1 && !["sendung", "serie", "video"].includes(segments[0] as string)) {
		if (!SECTION.test(segments[0] as string)) return null;
		segments = segments.slice(1);
	}
	const [kind, ...rest] = segments;
	if (kind === "sendung" && (rest.length === 1 || (rest.length === 2 && SLUG.test(rest[0] as string)))) {
		return { kind: "show", nativeId: rest.at(-1) as string };
	}
	if (kind === "serie" && (rest.length === 4 || rest.length === 5)) {
		const [slug, staffel, nativeId, number, code] = rest as [string, string, string, string, string?];
		const [, season, suffix] = SEASON.exec(staffel) ?? [];
		if (!SLUG.test(slug) || season === undefined || number !== season) return null;
		const show: Shape = { kind: "show", season: Number(season), nativeId };
		if (!code) return suffix ? null : show;
		if (code === "OV") show.variant = "original_version";
		else if (code === "AD") show.variant = "audio_description";
		// OmU is assumed for original with subtitles until an ARD season link confirms it.
		else if (code === "OmU") show.variant = "original_with_subtitles";
		else throw new UrlParseError(`unknown ARD variant: ${code}`);
		if (suffix === "originalversion" && code !== "OV") return null;
		if (suffix === "mit-audiodeskription" && code !== "AD") return null;
		return show;
	}
	if (kind === "video" && (rest.length === 1 || (rest.length === 4 && SECTION.test(rest[2] as string)))) {
		return { kind: "episode", nativeId: rest.at(-1) as string };
	}
	return null;
}

function storedOf(nativeId: string, word: string): string {
	if (!NATIVE_ID.test(nativeId)) throw refused(word);
	const stored = `${ARD}.${nativeId}`;
	if (stored.length > MAX_ID_LENGTH) {
		throw new UrlParseError(`the ARD ID ${nativeId} is longer than ${MAX_ID_LENGTH - ARD.length - 1} characters`);
	}
	return stored;
}

/** A link's shape and stored ID; a broadcaster's ID in a show's or episode's place is refused. */
function identify(scheme: string, path: string, word: string): Shape & { url: string } {
	if (!SCHEMES.has(scheme.toLowerCase())) throw refused(word);
	const shape = shapeOf(path);
	if (!shape) throw refused(word);
	if (looksLikeBroadcasterId(shape.nativeId)) {
		throw new UrlParseError(`${shape.nativeId} names an ARD broadcaster, not a show or episode: ${word}`);
	}
	return { ...shape, url: storedOf(shape.nativeId, word) };
}

/**
 * One word of an add or subscribe input: an ardmediathek.de link or a stored "ard.<id>". A stored ID does not say
 * whether it names a show or an episode, so resolveKind settles it; without one, it is an episode.
 */
export async function parseArdLink(word: string, link: Split, resolveKind?: ResolveKind): Promise<ParsedUrl> {
	if (!link.netloc) {
		const nativeId = word.slice(ARD.length + 1);
		const url = storedOf(nativeId, word);
		if (isBroadcasterId(nativeId)) return { type: "channel", url, vid_type: "videos" };
		if (looksLikeBroadcasterId(nativeId)) throw new UrlParseError(`not a valid ARD broadcaster ID: ${word}`);
		let kind: Awaited<ReturnType<ResolveKind>> = null;
		try {
			kind = (await resolveKind?.(url)) ?? null;
		} catch (error) {
			if (error instanceof CatalogError) throw new UrlParseError(error.message);
			throw error;
		}
		return { type: kind ?? "video", url, vid_type: "videos" };
	}
	const shape = identify(link.scheme, link.path, word);
	const type = shape.kind === "show" ? "channel" : "video";
	return {
		type,
		url: shape.url,
		vid_type: "videos",
		...(shape.season === undefined ? {} : { season: shape.season }),
		...(shape.variant ? { variants: [shape.variant] } : {}),
	};
}

export function isVariantSeasonLink(word: string): boolean {
	try {
		const link = urlparse(word);
		if (!isArdHost(link)) return false;
		return identify(link.scheme, link.path, word).variant !== undefined;
	} catch (error) {
		// Leave malformed links to the usual subscription error handling.
		if (error instanceof UrlParseError) return false;
		throw error;
	}
}

/** The episode a page link names, as a stored ID, or null. */
export function videoIdOfArdUrl(url: string): string | null {
	try {
		const parsed = new URL(url);
		if (parsed.username || parsed.password || parsed.protocol !== "https:" || !HOSTS.has(parsed.host)) return null;
		const shape = identify("https", parsed.pathname, url);
		return shape.kind === "episode" ? shape.url : null;
	} catch {
		return null;
	}
}
