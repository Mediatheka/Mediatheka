import type { Executor } from "../../shared/db/client.ts";
import { UrlParseError, urlparse } from "../../shared/lib/url-parser.ts";
import { getMessage, setMessage } from "../../shared/runtime/messages.ts";
import type { YtDlp } from "../../shared/ytdlp/index.ts";

// Parser._extract_channel_name: the channel ID behind a handle or custom URL, found with a flat yt-dlp listing
// that stops before the first entry. Handles stay cached for a week under channel:handlesearch:<handle>.

const WEEK = 3600 * 24 * 7;

function handleOf(url: string): string | null {
	const path = urlparse(url).path.replace(/^\/+/, "");
	if (!path.startsWith("@")) return null;
	const handle = path.split("/")[0];
	return handle || null;
}

export async function resolveChannelId(
	executor: Executor,
	ytdlp: Pick<YtDlp, "listEntries">,
	url: string,
): Promise<string> {
	const handle = handleOf(url);
	const key = handle && `channel:handlesearch:${handle.toLowerCase()}`;
	if (key) {
		const cached = await getMessage(executor, key);
		if (typeof cached.channel_id === "string" && cached.channel_id) return cached.channel_id;
	}
	const listing = await ytdlp.listEntries(url, { playlistEnd: 0 });
	if (!listing.ok) throw new UrlParseError(`failed to retrieve URL: ${listing.failure.message}`);
	const channelId = (listing.value as Record<string, unknown>).channel_id;
	if (typeof channelId === "string" && channelId) {
		if (key && handle) await setMessage(executor, key, { channel_id: channelId, handle }, WEEK);
		return channelId;
	}
	throw new UrlParseError(`failed to extract channel id from ${url}`);
}
