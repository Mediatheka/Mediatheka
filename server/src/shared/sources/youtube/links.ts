import { length } from "../../lib/python.ts";
import {
	type ParsedUrl,
	parseQs,
	type ResolveChannel,
	type Split,
	UrlParseError,
	urlunparse,
	type VideoType,
	type YoutubeType,
} from "../../lib/url-parser.ts";

// Django's URL parser (common/src/urlparser.py) for one word: a YouTube ID, handle or link.

export const BASE = "https://www.youtube.com/";

/** The hosts Django's parser takes as YouTube; any other domain is invalid. */
export function isYoutubeHost(link: Split): boolean {
	return link.netloc === "youtu.be" || link.netloc.includes("youtube.com");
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

async function findValidId(id: string, resolveChannel: ResolveChannel): Promise<Identified> {
	if (id === "LL" || id === "WL") return { type: "playlist", url: id };
	if (id.startsWith("@")) {
		return { type: "channel", url: await resolveChannel(`${BASE}${id}`) };
	}
	const size = length(id);
	if (size === 11) return { type: "video", url: id };
	if (size === 24) return { type: "channel", url: id };
	// Custom playlist IDs remain valid in saved links.
	if ([34, 26, 18, 13].includes(size) || id.startsWith("playlist_")) return { type: "playlist", url: id };
	throw new UrlParseError(`not a valid id_str: ${id}`);
}

async function expect(id: string | undefined, type: YoutubeType, resolveChannel: ResolveChannel): Promise<Identified> {
	if (id === undefined) throw new UrlParseError("list index out of range");
	const matched = await findValidId(id, resolveChannel);
	if (matched.type !== type) throw new UrlParseError(`${id} not of expected type ${type}`);
	return { type, url: id };
}

async function processUrl(parsed: Split, resolveChannel: ResolveChannel): Promise<Identified> {
	if (parsed.netloc === "youtu.be") return expect(parsed.path.replace(/^\/+|\/+$/g, ""), "video", resolveChannel);
	if (!isYoutubeHost(parsed)) throw new UrlParseError(`invalid domain: ${parsed.netloc}`);
	const query = parseQs(parsed.query);
	const v = query.get("v")?.[0];
	if (v !== undefined) return expect(v, "video", resolveChannel);
	const list = query.get("list")?.[0];
	if (list !== undefined) return expect(list, "playlist", resolveChannel);
	const paths = parsed.path.replace(/^\/+|\/+$/g, "").split("/");
	if (paths[0] === "shorts") return { ...(await expect(paths[1], "video", resolveChannel)), vid_type: "shorts" };
	if (paths[0] === "channel") return expect(paths[1], "channel", resolveChannel);
	if (paths[0] === "live") return expect(paths[1], "video", resolveChannel);
	return { type: "channel", url: await resolveChannel(urlunparse(parsed)) };
}

/** One word: a link when it has a host, otherwise a bare ID or handle. */
export async function parseYoutubeLink(
	word: string,
	parsed: Split,
	resolveChannel: ResolveChannel,
): Promise<ParsedUrl> {
	const identified = parsed.netloc ? await processUrl(parsed, resolveChannel) : await findValidId(word, resolveChannel);
	return { ...identified, vid_type: identified.vid_type ?? detectVideoType(parsed.path) };
}
