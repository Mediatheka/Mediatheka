import { type ParsedUrl, type ResolveKind, type Split, UrlParseError } from "../../lib/url-parser.ts";
import { MAX_ID_LENGTH } from "../ids.ts";
import { CatalogError } from "../source.ts";
import { isBroadcasterId, ZDF } from "./catalog.ts";
import { NATIVE_ID } from "./client.ts";

// The zdf.de links the archive takes, all of them here; any other path of the site is refused, and so are the
// sister sites (zdfheute.de, logo.de, 3sat.de, phoenix.de, kika.de), whose pages the same API does not reliably
// answer for. The slug of a show or episode is its canonical ID at ZDF.
//   /<category>/<show>              a show; ?staffel=<n> names one season of it
//   /<show>                         a show, as the site redirects it to its category
//   /video/<category>/<show>/<episode>  an episode, which also names its show; /play/ is the same page
//   /video/<episode>                an episode, as the site redirects it to its full link
// Links of the site before 2025 end in ".html" and are refused: the API knows their pages by other names.

export const WEB = "https://www.zdf.de";
const HOSTS = new Set(["www.zdf.de", "zdf.de"]);
const SCHEMES = new Set(["http", "https"]);
const EPISODE_PAGES = new Set(["video", "play"]);
const SEASON = /^\d{1,9}$/;

type Shape = { kind: "show" | "episode"; nativeId: string };

export function isZdfHost(link: Split): boolean {
	return HOSTS.has(link.netloc.toLowerCase());
}

function refused(word: string): UrlParseError {
	return new UrlParseError(`not a ZDF Mediathek show or episode link: ${word}`);
}

/** The shape a link's path has, or null for any other path. */
function shapeOf(path: string): Shape | null {
	let segments = path.split("/");
	if (segments[0] !== "") return null;
	segments = segments.slice(1);
	if (segments.at(-1) === "") segments = segments.slice(0, -1);
	if (segments.length === 0 || !segments.every((segment) => NATIVE_ID.test(segment))) return null;
	const [first, ...rest] = segments as [string, ...string[]];
	if (EPISODE_PAGES.has(first)) {
		return rest.length === 1 || rest.length === 3 ? { kind: "episode", nativeId: rest.at(-1) as string } : null;
	}
	if (segments.length <= 2) return { kind: "show", nativeId: segments.at(-1) as string };
	return null;
}

function storedOf(nativeId: string, word: string): string {
	if (!NATIVE_ID.test(nativeId)) throw refused(word);
	const stored = `${ZDF}.${nativeId}`;
	if (stored.length > MAX_ID_LENGTH) {
		throw new UrlParseError(`the ZDF ID ${nativeId} is longer than ${MAX_ID_LENGTH - ZDF.length - 1} characters`);
	}
	return stored;
}

/** The season a show link's ?staffel= names, null for none; any other query is left alone, as the site does. */
function seasonOf(query: string, word: string): number | null {
	const values = new URLSearchParams(query).getAll("staffel");
	if (values.length === 0) return null;
	if (values.length > 1 || !SEASON.test(values[0] as string)) throw refused(word);
	return Number(values[0]);
}

/**
 * One word of an add or subscribe input: a zdf.de link or a stored "zdf.<slug>". A stored ID does not say whether
 * it names a show or an episode, so resolveKind settles it; without one, it is an episode.
 */
export async function parseZdfLink(word: string, link: Split, resolveKind?: ResolveKind): Promise<ParsedUrl> {
	if (!link.netloc) {
		const nativeId = word.slice(ZDF.length + 1);
		if (isBroadcasterId(nativeId)) return { type: "channel", url: word, vid_type: "videos" };
		const url = storedOf(nativeId, word);
		let kind: Awaited<ReturnType<ResolveKind>> = null;
		try {
			kind = (await resolveKind?.(url)) ?? null;
		} catch (error) {
			if (error instanceof CatalogError) throw new UrlParseError(error.message);
			throw error;
		}
		return { type: kind ?? "video", url, vid_type: "videos" };
	}
	if (!SCHEMES.has(link.scheme.toLowerCase())) throw refused(word);
	// The split drops a ";" with nothing after it, so the word itself is checked: no page of the site takes
	// path parameters, and videoIdOfZdfUrl sees them in its path.
	if (link.params || /;/.test(word.split(/[?#]/, 1)[0] as string)) throw refused(word);
	const shape = shapeOf(link.path);
	if (!shape) throw refused(word);
	const url = storedOf(shape.nativeId, word);
	if (shape.kind === "episode") return { type: "video", url, vid_type: "videos" };
	const season = seasonOf(link.query, word);
	return { type: "channel", url, vid_type: "videos", ...(season === null ? {} : { season }) };
}

/** The episode a page link names, as a stored ID, or null. */
export function videoIdOfZdfUrl(url: string): string | null {
	try {
		const parsed = new URL(url);
		if (parsed.username || parsed.password || parsed.protocol !== "https:" || !HOSTS.has(parsed.host)) return null;
		const shape = shapeOf(parsed.pathname);
		return shape?.kind === "episode" ? storedOf(shape.nativeId, url) : null;
	} catch {
		return null;
	}
}
