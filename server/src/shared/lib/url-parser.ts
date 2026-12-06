import { length, split } from "./python.ts";

// Django's URL parser (common/src/urlparser.py): YouTube IDs and links of a whitespace-separated string.

export type YoutubeType = "video" | "channel" | "playlist";
export type VideoType = "videos" | "streams" | "shorts" | "unknown";
export type ParsedUrl = { type: YoutubeType; url: string; vid_type: VideoType };

/** Django's ValueError, IndexError and AttributeError of parsing: callers answer "not found". */
export class UrlParseError extends Error {
	override name = "UrlParseError";
}

/**
 * Looks up the channel ID behind a handle or custom channel URL (yt-dlp, cached for a week in Django).
 * Rejects with UrlParseError when the lookup fails.
 */
export type ResolveChannel = (url: string) => Promise<string>;

type Split = { scheme: string; netloc: string; path: string; params: string; query: string; fragment: string };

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
function urlunparse({ scheme, netloc, path, params, query, fragment }: Split): string {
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
function parseQs(query: string): Map<string, string[]> {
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

const VIDEO_TYPES: readonly VideoType[] = ["videos", "streams", "shorts", "unknown"];

function detectVideoType(path: string): VideoType {
	const last =
		path
			.replace(/^\/+|\/+$/g, "")
			.split("/")
			.at(-1) ?? "";
	return VIDEO_TYPES.find((type) => type === last) ?? "unknown";
}

type Identified = { type: YoutubeType; url: string; vid_type?: VideoType };

/** Parses every word; one invalid word fails the whole string, as in Django. */
export async function parseYoutubeUrls(input: string, resolveChannel: ResolveChannel): Promise<ParsedUrl[]> {
	async function findValidId(id: string): Promise<Identified> {
		if (id === "LL" || id === "WL") return { type: "playlist", url: id };
		if (id.startsWith("@")) {
			return { type: "channel", url: await resolveChannel(`https://www.youtube.com/${id}`) };
		}
		const size = length(id);
		if (size === 11) return { type: "video", url: id };
		if (size === 24) return { type: "channel", url: id };
		// Custom playlist IDs remain valid in saved links.
		if ([34, 26, 18, 13].includes(size) || id.startsWith("playlist_")) return { type: "playlist", url: id };
		throw new UrlParseError(`not a valid id_str: ${id}`);
	}

	async function expect(id: string | undefined, type: YoutubeType): Promise<Identified> {
		if (id === undefined) throw new UrlParseError("list index out of range");
		const matched = await findValidId(id);
		if (matched.type !== type) throw new UrlParseError(`${id} not of expected type ${type}`);
		return { type, url: id };
	}

	async function processUrl(parsed: Split): Promise<Identified> {
		if (parsed.netloc === "youtu.be") return expect(parsed.path.replace(/^\/+|\/+$/g, ""), "video");
		if (!parsed.netloc.includes("youtube.com")) throw new UrlParseError(`invalid domain: ${parsed.netloc}`);
		const query = parseQs(parsed.query);
		const v = query.get("v")?.[0];
		if (v !== undefined) return expect(v, "video");
		const list = query.get("list")?.[0];
		if (list !== undefined) return expect(list, "playlist");
		const paths = parsed.path.replace(/^\/+|\/+$/g, "").split("/");
		if (paths[0] === "shorts") return { ...(await expect(paths[1], "video")), vid_type: "shorts" };
		if (paths[0] === "channel") return expect(paths[1], "channel");
		if (paths[0] === "live") return expect(paths[1], "video");
		return { type: "channel", url: await resolveChannel(urlunparse(parsed)) };
	}

	const ids: ParsedUrl[] = [];
	for (const word of split(input)) {
		const parsed = urlparse(word);
		const identified = parsed.netloc ? await processUrl(parsed) : await findValidId(word);
		ids.push({ ...identified, vid_type: identified.vid_type ?? detectVideoType(parsed.path) });
	}
	return ids;
}
