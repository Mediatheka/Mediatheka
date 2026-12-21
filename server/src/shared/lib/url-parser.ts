// Django's URL parser (common/src/urlparser.py): the link splitting and the result shape of its parse. Which links
// and IDs a word may be is the business of each source (shared/sources).

export type YoutubeType = "video" | "channel" | "playlist";
export type VideoType = "videos" | "streams" | "shorts" | "unknown";
/** Season and variants narrow a channel listing when a link names them. */
export type ParsedUrl = {
	type: YoutubeType;
	url: string;
	vid_type: VideoType;
	season?: number;
	variants?: readonly string[] | null;
};

/** Django's ValueError, IndexError and AttributeError of parsing: callers answer "not found". */
export class UrlParseError extends Error {
	override name = "UrlParseError";
}

/**
 * Looks up the channel ID behind a handle or custom channel URL (yt-dlp, cached for a week in Django).
 * Rejects with UrlParseError when the lookup fails.
 */
export type ResolveChannel = (url: string) => Promise<string>;

/**
 * Whether a stored ID whose shape does not tell names a channel or a video: from the rows that hold it or from its
 * source; null when nothing says, which leaves the source's default.
 */
export type ResolveKind = (storedId: string) => Promise<"channel" | "video" | null>;

export type Split = { scheme: string; netloc: string; path: string; params: string; query: string; fragment: string };

const SCHEME = /^[A-Za-z][A-Za-z0-9+.-]*$/;

const USES_PARAMS = new Set([
	"",
	"ftp",
	"hdl",
	"prospero",
	"http",
	"imap",
	"https",
	"shttp", // codespell:ignore shttp
	"rtsp",
	"rtsps",
	"rtspu",
	"sip",
	"sips",
	"mms",
	"sftp",
	"tel",
]);

/** urllib.parse.urlparse of Python 3.14, without its IPv6 host checks beyond bracket balance. */
export function urlparse(input: string): Split {
	// Python strips leading C0 controls and spaces and drops tabs and newlines anywhere.
	// biome-ignore lint/suspicious/noControlCharactersInRegex: the C0 range is the point.
	let url = input.replace(/^[\x00-\x20]+/, "").replace(/[\t\r\n]/g, "");
	let scheme = "";
	let netloc = "";
	let query = "";
	let fragment = "";
	const colon = url.indexOf(":");
	if (colon > 0 && SCHEME.test(url.slice(0, colon))) {
		scheme = url.slice(0, colon).toLowerCase();
		url = url.slice(colon + 1);
	}
	if (url.startsWith("//")) {
		let end = url.length;
		for (const delimiter of "/?#") {
			const at = url.indexOf(delimiter, 2);
			if (at >= 0) end = Math.min(end, at);
		}
		netloc = url.slice(2, end);
		url = url.slice(end);
		if (netloc.includes("[") !== netloc.includes("]")) throw new UrlParseError("Invalid IPv6 URL");
	}
	const hash = url.indexOf("#");
	if (hash >= 0) {
		fragment = url.slice(hash + 1);
		url = url.slice(0, hash);
	}
	const question = url.indexOf("?");
	if (question >= 0) {
		query = url.slice(question + 1);
		url = url.slice(0, question);
	}
	// _splitparams: ";params" of the last path segment.
	let params = "";
	if (USES_PARAMS.has(scheme) && url.includes(";")) {
		const at = url.includes("/") ? url.indexOf(";", url.lastIndexOf("/")) : url.indexOf(";");
		if (at >= 0) {
			params = url.slice(at + 1);
			url = url.slice(0, at);
		}
	}
	return { scheme, netloc, path: url, params, query, fragment };
}

/** urllib.parse.urlunparse, which is ParseResult.geturl(). */
export function urlunparse({ scheme, netloc, path, params, query, fragment }: Split): string {
	let url = params ? `${path};${params}` : path;
	if (netloc) {
		if (url && !url.startsWith("/")) url = `/${url}`;
		url = `//${netloc}${url}`;
	} else if (url.startsWith("//")) url = `//${url}`;
	if (scheme) url = `${scheme}:${url}`;
	if (query) url += `?${query}`;
	if (fragment) url += `#${fragment}`;
	return url;
}

/** parse_qs(query): blank values dropped, first value of each key kept by the callers. */
export function parseQs(query: string): Map<string, string[]> {
	const result = new Map<string, string[]>();
	for (const pair of query.split("&")) {
		const at = pair.indexOf("=");
		if (at < 0 || at === pair.length - 1) continue;
		const [name, value] = new URLSearchParams(`a=${pair.slice(0, at)}&b=${pair.slice(at + 1)}`).values();
		if (name === undefined || value === undefined) continue;
		const values = result.get(name);
		if (values) values.push(value);
		else result.set(name, [value]);
	}
	return result;
}
