import { sql } from "drizzle-orm";
import type { Database } from "../../shared/db/client.ts";
import type { Json } from "../../shared/lib/drf-fields.ts";
import { durationString } from "../../shared/lib/format.ts";
import { deleteVideo, findVideoRecord, videoData } from "../videos/index.ts";
import { IGNORE_ROLLING_WINDOW } from "./schema.ts";
import { COLUMNS, saveDownload, selectRows } from "./service.ts";

// backend/download/src/queue.py delete_and_ignore: the rolling window's prune. The ignore row is written before the
// media goes, and carries the reason that lets a subscribed playlist bring the video back.

/** YoutubeVideo.delete_media_file's FileNotFoundError: the video to prune is not indexed (any more). */
export class VideoNotIndexedError extends Error {
	constructor(videoId: string) {
		super(`${videoId}: video is not indexed`);
		this.name = "VideoNotIndexedError";
	}
}

/**
 * Ignores each archived video with reason rolling_window (an existing ignore stays as it is) and deletes it with
 * its files. Stops at the first video that is not indexed, as Django does.
 */
export async function deleteAndIgnore(
	database: Database,
	mediaDir: string,
	videoIds: readonly string[],
	now: () => number = () => Date.now() / 1000,
): Promise<void> {
	for (const videoId of videoIds) {
		const record = await findVideoRecord(database.db, videoId);
		if (record) {
			await database.transaction(async (tx) => {
				const [existing] = await selectRows(tx, sql`SELECT ${COLUMNS} FROM download WHERE id = ${videoId}`);
				if (existing?.status === "ignore") return;
				const data = videoData(record);
				await saveDownload(tx, {
					youtube_id: record.row.id,
					channel_id: record.row.channelId,
					title: record.row.title,
					status: "ignore",
					vid_type: record.row.videoType,
					timestamp: existing ? existing.timestamp : Math.trunc(now()),
					channel_indexed: true,
					channel_name: record.channel.name,
					duration: durationString(record.row.duration),
					published: (data.published ?? null) as Json,
					vid_thumb_url: (data.vid_thumb_url ?? null) as Json,
					ignore_reason: IGNORE_ROLLING_WINDOW,
				});
			});
		}
		console.log(`${videoId}: delete video`);
		if (!(await deleteVideo(database, mediaDir, videoId))) throw new VideoNotIndexedError(videoId);
	}
}
