import { stat } from "node:fs/promises";
import { relative } from "node:path";
import type { Database } from "../../shared/db/client.ts";
import { durationString } from "../../shared/lib/format.ts";
import { probeMedia } from "../../shared/media-tools/probe.ts";
import { runTool, ToolError } from "../../shared/media-tools/process.ts";
import { newMediaUrl } from "../../shared/storage/storage.ts";
import { buildPublished } from "../downloads/downloader.ts";
import type { MaintenanceDeps } from "./deps.ts";
import { archiveMedia, type EmbeddedVideo } from "./embed.ts";
import { EmbedError } from "./embed-error.ts";

// django:video/src/index.py YoutubeVideo.build_json(download_metadata=...) for a local file: the document from
// yt-dlp metadata (or an import's .info.json), the channel, and the file's own streams and duration.

/** get_duration_sec: ffprobe's format duration in whole seconds, 0 for N/A; a failing ffprobe throws. */
async function durationSeconds(deps: MaintenanceDeps, path: string): Promise<number> {
	const result = await runTool(
		deps.tools.ffprobe ?? "ffprobe",
		["-v", "error", "-show_entries", "format=duration", "-of", "default=noprint_wrappers=1:nokey=1", path],
		{ env: deps.tools.env },
	);
	if (result.code !== 0) throw new ToolError(`ffprobe could not read ${path}`);
	const raw = result.stdout.toString("utf8").trim();
	if (raw === "N/A") return 0;
	const seconds = Number.parseFloat(raw);
	if (!Number.isFinite(seconds)) throw new ToolError(`ffprobe gave no duration for ${path}`);
	return Math.trunc(seconds);
}

function get(meta: Record<string, unknown>, key: string, fallback: unknown): unknown {
	return Object.hasOwn(meta, key) ? meta[key] : fallback;
}

/**
 * process_youtube_meta, _add_channel, add_file_path and the media of build_json. An archived MP4 (the rescan)
 * is probed as a self-contained file and its channel art is not downloaded; an import file is probed as is.
 */
export async function videoFromMetadata(
	deps: MaintenanceDeps,
	database: Database,
	videoId: string,
	meta: Record<string, unknown>,
	mediaPath: string,
	{ archived, videoType = "videos" }: { archived: boolean; videoType?: string },
): Promise<EmbeddedVideo> {
	if (meta.id !== videoId) {
		throw new EmbedError(
			`[reindex][${videoId}] got an unexpected redirect to ${String(meta.id)}, you are probably getting blocked by YT. See FAQ for more details.`,
		);
	}
	if (!Object.hasOwn(meta, "channel_id")) throw new EmbedError("'channel_id'");
	if (!Object.hasOwn(meta, "title")) throw new EmbedError("'title'");
	const now = (deps.now ?? (() => Math.trunc(Date.now() / 1000)))();
	const doc: Record<string, unknown> = {
		active: true,
		category: get(meta, "categories", []),
		date_downloaded: now,
		published: buildPublished(meta, videoId),
		tags: get(meta, "tags", []),
		title: meta.title,
		vid_last_refresh: now,
		vid_thumb_url: (meta.thumbnail as string | undefined) || "",
		vid_type: videoType,
		youtube_id: videoId,
	};
	if (meta.description) doc.description = meta.description;
	const channel = await deps.indexChannel(database, String(meta.channel_id), {
		fallback: meta,
		downloadArt: !archived,
	});
	doc.channel = channel;
	doc.media_url = archived ? relative(deps.storage.mediaDir, mediaPath) : newMediaUrl(channel, videoId);
	if (archived) {
		Object.assign(doc, await archiveMedia(deps, mediaPath));
	} else {
		const duration = await durationSeconds(deps, mediaPath);
		doc.player = { duration, duration_str: durationString(duration), watched: false };
		const probe =
			deps.probe ??
			((file, options) => probeMedia(file, { ...options, ffprobe: deps.tools.ffprobe, env: deps.tools.env }));
		doc.streams = (await probe(mediaPath, { archived: false })).streams;
		doc.media_size = (await stat(mediaPath)).size;
	}
	return doc as EmbeddedVideo;
}
