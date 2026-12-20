import { z } from "zod";
import type { Database } from "../../shared/db/client.ts";
import { defineJob, type JobDefinition } from "../../shared/jobs/index.ts";
import { countOf } from "../../shared/lib/plural.ts";
import type { Storage } from "../../shared/storage/index.ts";
import type { YtDlp } from "../../shared/ytdlp/index.ts";
import type { PlaylistArt } from "../playlists/index.ts";
import { checkReindexData } from "../tasks/jobs/check-reindex.ts";
import { checkVideoAvailabilityData } from "../tasks/jobs/check-video-availability.ts";
import { manualImportData } from "../tasks/jobs/manual-import.ts";
import { rescanFilesystemData } from "../tasks/jobs/rescan-filesystem.ts";
import { thumbnailCheckData } from "../tasks/jobs/thumbnail-check.ts";
import { type AvailabilityDeps, checkAvailability } from "./availability.ts";
import type { MaintenanceDeps } from "./deps.ts";
import { manualImport } from "./manual-import.ts";
import { createReindex, queueOutdated, queueRefresh } from "./refresh.ts";
import { rescanFilesystem } from "./rescan.ts";
import { cleanUpThumbnails, type ThumbnailCheckDeps, validateThumbnails } from "./thumbnails.ts";

// The check_reindex, check_video_availability and thumbnail_check handlers (django:task/tasks.py); the worker swaps
// them in for the "not ported" definitions of features/tasks, which keep names, schemas and arguments.

export type MaintenanceJobsDeps = Readonly<{
	database: Database;
	storage: Storage;
	ytdlp: Pick<YtDlp, "extractInfo" | "listEntries">;
	/** youtube_cookie_is_valid: true unless cookie import is on and the session check fails. */
	cookieValid: () => Promise<boolean>;
	/** features/downloads' videoThumbs (ThumbManager for videos and channels). */
	thumbs: {
		download: ThumbnailCheckDeps["videoThumb"];
		channelArt: ThumbnailCheckDeps["channelArt"];
	};
	/** ThumbManager(id, "playlist").download(url); playlist art rendering is archive maintenance's. */
	playlistArt: PlaylistArt;
	/** YoutubeChannel.build_json(upload=True) of a playlist's owner. */
	indexChannel: (channelId: string) => Promise<void>;
	/** Queues index_playlists for a channel (the job runner's enqueue). */
	indexPlaylists?: (channelId: string) => Promise<void>;
	clock?: () => Date;
	sleep?: (ms: number) => Promise<void>;
	random?: () => number;
	availability?: Pick<AvailabilityDeps, "activeMaxBatchSize" | "inactiveBatchSize">;
}>;

const manualIds = z.record(z.string(), z.array(z.string()));

export function maintenanceJobs(deps: MaintenanceJobsDeps): JobDefinition[] {
	const clock = deps.clock ?? (() => new Date());
	const refreshDeps = {
		storage: deps.storage,
		database: deps.database,
		ytdlp: deps.ytdlp,
		cookieValid: deps.cookieValid,
		channelArt: (channelId: string, urls: Parameters<ThumbnailCheckDeps["channelArt"]>[1]) =>
			deps.thumbs.channelArt(channelId, urls),
		playlistArt: deps.playlistArt,
		indexChannel: deps.indexChannel,
		indexPlaylists: deps.indexPlaylists,
		now: () => Math.trunc(clock().getTime() / 1000),
		sleep: deps.sleep,
		random: deps.random,
	};
	const thumbnailDeps: ThumbnailCheckDeps = {
		database: deps.database,
		storage: deps.storage,
		videoThumb: deps.thumbs.download,
		channelArt: deps.thumbs.channelArt,
		playlistArt: deps.playlistArt,
	};
	return [
		defineJob(
			"check_reindex",
			checkReindexData,
			async (data, task) => {
				// Jobs queued before the split may still name videos; those are no longer refreshed.
				const manual = data.data === undefined || data.data === false ? null : data.data;
				if (manual) {
					const kinds = manualIds.parse(
						Object.fromEntries(Object.entries(manual).filter(([kind]) => kind !== "video")),
					);
					if (!Object.keys(kinds).length) return null;
					await task.progress(["Queue channels and playlists for refresh."]);
					await queueRefresh(deps.database, kinds);
				}
				const reindex = createReindex(refreshDeps, task);
				if (!manual) await queueOutdated(deps.database, reindex.now);
				await reindex.reindexAll();
				return reindex.message();
			},
			{ positional: ["data", "extract_videos"] },
		),
		defineJob("check_video_availability", checkVideoAvailabilityData, async (_data, task) => {
			const checked = await checkAvailability(
				{
					database: deps.database,
					ytdlp: deps.ytdlp,
					cookieValid: deps.cookieValid,
					now: clock,
					sleep: deps.sleep,
					random: deps.random,
					...deps.availability,
				},
				task,
			);
			return availabilitySummary(checked);
		}),
		defineJob("thumbnail_check", thumbnailCheckData, async (_data, task) => {
			await validateThumbnails(thumbnailDeps);
			await cleanUpThumbnails(thumbnailDeps, task);
			return null;
		}),
	];
}
// The rescan_filesystem and manual_import handlers; the worker swaps them in for the "not ported" definitions of
// features/tasks, which keep the names, schemas and positional arguments. prefer_local is accepted and ignored:
// both read the MP4 first, as in Django since jobs stopped passing it.

export function filesystemJobs(deps: MaintenanceDeps): JobDefinition[] {
	return [
		defineJob(
			"rescan_filesystem",
			rescanFilesystemData,
			(data, context) => rescanFilesystem(deps, data.ignore_error, context),
			{
				positional: ["ignore_error", "prefer_local"],
			},
		),
		defineJob("manual_import", manualImportData, (data, context) => manualImport(deps, data.ignore_error, context), {
			positional: ["ignore_error", "prefer_local"],
		}),
	];
}

/** The check_video_availability result: how many videos it checked, nothing when none. */
export function availabilitySummary(checked: number): string | null {
	return checked ? `Checked availability for ${countOf(checked, "video", "videos")}.` : null;
}
