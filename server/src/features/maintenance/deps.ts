import type { Database } from "../../shared/db/client.ts";
import { videoUrl } from "../../shared/sources/index.ts";
import type { DownloadSettings, YtDlp } from "../../shared/ytdlp/index.ts";
import type { ChannelData } from "../channels/index-channel.ts";
import type { VideoThumbs } from "../downloads/thumbnails.ts";
import type { EmbedDeps } from "./embed.ts";

/** What the rescan and the manual import need besides the archive reader. */
export type MaintenanceDeps = EmbedDeps &
	Readonly<{
		ytdlp: Pick<YtDlp, "extractInfo">;
		/** YoutubeChannel.build_json(upload=True, fallback=...) through the given database (transaction). */
		indexChannel: (
			database: Database,
			channelId: string,
			options: { fallback: Record<string, unknown>; downloadArt: boolean },
		) => Promise<ChannelData>;
		thumbs: VideoThumbs;
		settings: () => Promise<{ downloads: DownloadSettings }>;
		sleep?: (ms: number) => Promise<void>;
		random?: () => number;
		now?: () => number;
	}>;

/** rand_sleep: a random pause around the configured sleep interval between requests to YouTube. */
export async function randSleep(deps: MaintenanceDeps): Promise<void> {
	const interval = (await deps.settings()).downloads.sleep_interval;
	if (!interval) return;
	const low = Math.trunc(interval * 0.5);
	const high = Math.trunc(interval * 1.5);
	if (high <= low) return;
	const random = deps.random ?? Math.random;
	const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
	await sleep((low + Math.floor(random() * (high - low))) * 1000);
}

/** get_from_youtube: the yt-dlp metadata of a video, or null when there is none. */
export async function videoFromYoutube(
	deps: MaintenanceDeps,
	videoId: string,
): Promise<Record<string, unknown> | null> {
	console.log(`${videoId}: get metadata from youtube`);
	const info = await deps.ytdlp.extractInfo(videoUrl(videoId));
	return info.ok ? (info.value as Record<string, unknown>) : null;
}
