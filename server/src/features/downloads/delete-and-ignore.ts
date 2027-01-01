import { sql } from "drizzle-orm";
import type { Database } from "../../shared/db/client.ts";
import type { Json } from "../../shared/lib/drf-fields.ts";
import { durationString } from "../../shared/lib/format.ts";
import { deleteVideo, findVideoRecord, videoData } from "../videos/index.ts";
import { type IGNORE_GLOBAL_TITLE_FILTER, IGNORE_ROLLING_WINDOW, type IGNORE_TITLE_FILTER } from "./schema.ts";
import { COLUMNS, saveDownload, selectRows } from "./service.ts";

// django:download/src/queue.py delete_and_ignore: the rolling window's prune. The ignore row is written before the
// media goes, and carries the reason that lets a subscribed playlist bring the video back.

/** YoutubeVideo.delete_media_file's FileNotFoundError: the video to prune is not indexed (any more). */
export class VideoNotIndexedError extends Error {
	constructor(videoId: string) {
		super(`${videoId}: video is not indexed`);
		this.name = "VideoNotIndexedError";
	}
}

/**
 * Ignores each archived video and deletes it with its files. An existing ignore keeps its reason,
 * except that a title filter's reason replaces rolling_window. Stops at the first unindexed video.
 */
export async function deleteAndIgnore(
	database: Database,
	mediaDir: string,
	videoIds: readonly string[],
	now: () => number = () => Date.now() / 1000,
	reason:
		| typeof IGNORE_ROLLING_WINDOW
		| typeof IGNORE_TITLE_FILTER
		| typeof IGNORE_GLOBAL_TITLE_FILTER = IGNORE_ROLLING_WINDOW,
	remove?: (path: string) => Promise<void>,
	expected?: { channelId: string; videoType: string },
): Promise<void> {
	for (const videoId of videoIds) {
		const record = await findVideoRecord(database.db, videoId);
		if (record) {
			await database.transaction(async (tx) => {
				const [existing] = await selectRows(tx, sql`SELECT ${COLUMNS} FROM download WHERE id = ${videoId} FOR UPDATE`);
				if (existing?.status === "ignore") {
					// A rolling-window ignore may come back through a subscribed playlist; a title-filter one must not.
					if (reason !== IGNORE_ROLLING_WINDOW) {
						await tx.rows(sql`
							UPDATE download SET metadata = jsonb_set(metadata, '{ignore_reason}', to_jsonb(${reason}::text))
							WHERE id = ${videoId} AND status = 'ignore' AND metadata ->> 'ignore_reason' = ${IGNORE_ROLLING_WINDOW}
						`);
					}
					return;
				}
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
					ignore_reason: reason,
				});
			});
		}
		console.log(`${videoId}: delete video`);
		if (!(await deleteVideo(database, mediaDir, videoId, remove, expected))) throw new VideoNotIndexedError(videoId);
	}
}
