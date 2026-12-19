import { PY_SPACE, pyStr, pyStrip } from "../../lib/drf-fields.ts";
import { length } from "../../lib/python.ts";
import { urlparse } from "../../lib/url-parser.ts";
import { BASE } from "./links.ts";

// django:channel/src/request.py parse_channel_input: the YouTube channel addresses accounts may request.

const MAX_URL_LENGTH = 300;
const HOSTS = new Set(["youtube.com", "www.youtube.com", "m.youtube.com"]);
const TABS = new Set(["featured", "videos", "shorts", "streams", "live", "playlists", "about"]);
const ID_RE = /^UC[A-Za-z0-9_-]{22}$/;
// Python's \w on str: letters, digits and underscore of any script.
const HANDLE_RE = /^@[\p{L}\p{N}_.-]{3,100}$/u;
const NAME_RE = /^[\p{L}\p{N}_.%-]{1,100}$/u;
const WHITESPACE = new RegExp(`[${PY_SPACE}]`, "u");

/** A ValueError of parse_channel_input; its message is the API's error. */
export class ChannelAddressError extends Error {}

/** A ValueError of urllib's port property. */
function portOf(hostinfo: string): number | null {
	const bracket = hostinfo.indexOf("[");
	const port =
		bracket >= 0
			? (() => {
					const rest = hostinfo.slice(bracket + 1);
					const close = rest.indexOf("]");
					const after = close >= 0 ? rest.slice(close + 1) : "";
					const colon = after.indexOf(":");
					return colon >= 0 ? after.slice(colon + 1) : "";
				})()
			: hostinfo.includes(":")
				? hostinfo.slice(hostinfo.indexOf(":") + 1)
				: "";
	if (!port) return null;
	if (!/^[0-9]+$/.test(port)) {
		throw new ChannelAddressError(`Port could not be cast to integer value as ${pyStr([port]).slice(1, -1)}`);
	}
	const value = Number(port);
	if (value > 65535) throw new ChannelAddressError("Port out of range 0-65535");
	return value;
}

/** _path_segments: a bare handle, or the path of a YouTube URL. */
function pathSegments(value: string): string[] {
	if (value.startsWith("@")) return [value];
	const parsed = urlparse(value.includes("://") ? value : `https://${value}`);
	if (parsed.scheme !== "http" && parsed.scheme !== "https") throw new ChannelAddressError("invalid channel address");
	const at = parsed.netloc.lastIndexOf("@");
	const userinfo = at >= 0 ? parsed.netloc.slice(0, at) : null;
	const hostinfo = at >= 0 ? parsed.netloc.slice(at + 1) : parsed.netloc;
	const colon = userinfo?.indexOf(":") ?? -1;
	const username = userinfo === null ? null : colon >= 0 ? userinfo.slice(0, colon) : userinfo;
	const password = userinfo !== null && colon >= 0 ? userinfo.slice(colon + 1) : null;
	if (username || password || portOf(hostinfo)) throw new ChannelAddressError("invalid channel address");
	const bracket = hostinfo.indexOf("[");
	const hostname = (bracket >= 0 ? hostinfo.slice(bracket + 1).split("]")[0] : hostinfo.split(":")[0]) ?? "";
	if (!HOSTS.has(hostname.toLowerCase())) throw new ChannelAddressError("not a YouTube channel address");
	return parsed.path.replace(/^\/+|\/+$/g, "").split("/");
}

/**
 * parse_channel_input: the canonical URL and, when the input names it, the channel ID. No network. Only YouTube
 * channel forms pass: a UC… ID, @handle, and URLs of /channel/UC…, /@handle, /c/name, /user/name with an optional tab.
 */
export function parseChannelInput(raw: string): { url: string; channelId: string | null } {
	const value = pyStrip(raw ?? "");
	if (!value || length(value) > MAX_URL_LENGTH || WHITESPACE.test(value)) {
		throw new ChannelAddressError("invalid channel address");
	}
	if (ID_RE.test(value)) return { url: `${BASE}channel/${value}`, channelId: value };
	let segments = pathSegments(value);
	if (segments.length > 1 && TABS.has(segments.at(-1) ?? "")) segments = segments.slice(0, -1);
	const [first = "", second = ""] = segments;
	if (segments.length === 1 && HANDLE_RE.test(first)) return { url: `${BASE}${first}`, channelId: null };
	if (segments.length === 2 && NAME_RE.test(second)) {
		if (first === "channel" && ID_RE.test(second)) return { url: `${BASE}channel/${second}`, channelId: second };
		if (first === "c" || first === "user") return { url: `${BASE}${first}/${second}`, channelId: null };
	}
	throw new ChannelAddressError("not a YouTube channel address");
}
