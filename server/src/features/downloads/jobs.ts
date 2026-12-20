import type { Database } from "../../shared/db/client.ts";
import { defineJob, type JobContext, type JobDefinition, RetryJob } from "../../shared/jobs/index.ts";
import { countOf } from "../../shared/lib/plural.ts";
import type { ParsedUrl } from "../../shared/lib/url-parser.ts";
import type { TagPython } from "../../shared/media-tools/archive-tags.ts";
import type { ImageTools } from "../../shared/media-tools/image.ts";
import { parseLinks, resolveKindThrough, sourceOfId } from "../../shared/sources/index.ts";
import { libraryLink } from "../../shared/sources/youtube/library.ts";
import type { Storage } from "../../shared/storage/index.ts";
import type { DownloadSettings, YtDlp } from "../../shared/ytdlp/index.ts";
import { buildChannel, type ChannelIndexDeps, indexChannel, indexDescribedChannel } from "../channels/index-channel.ts";
import type { SubscriptionSizes } from "../channels/remote.ts";
import { knownKind } from "../channels/stored-kind.ts";
import { downloadPendingData } from "../tasks/jobs/download-pending.ts";
import { extractDownloadData } from "../tasks/jobs/extract-download.ts";
import { createDownloader, type DownloaderDeps } from "./downloader.ts";
import { createPendingList, type PendingDeps, type PlaylistListing, type QueueEntry } from "./pending.ts";
import { resolveChannelId } from "./resolve-channel.ts";
import { videoThumbs } from "./thumbnails.ts";

// The extract_download and download_pending handlers with what they need; the worker swaps them in for the
// "not ported" definitions of features/tasks, which keep the names, schemas and positional arguments.

export type DownloadJobsDeps = Readonly<{
	database: Database;
	ytdlp: YtDlp;
	storage: Storage;
	appDir: string;
	cacheDir: string;
	timeZone: string;
	python: TagPython;
	tools: ImageTools;
	/** The stored application settings (AppConfig().config). */
	settings: () => Promise<{ downloads: DownloadSettings; subscriptions: SubscriptionSizes }>;
	enqueue: (name: "download_pending", data: { auto_only: boolean }) => Promise<unknown>;
	/** YoutubePlaylist.update_playlist; without it playlist URLs extract nothing. */
	playlist?: (playlistId: string) => Promise<PlaylistListing | null>;
	reconcileWindows?: DownloaderDeps["reconcileWindows"];
	postProcess?: DownloaderDeps["postProcess"];
	isShorts?: (videoId: string) => Promise<boolean>;
}>;

/** helper.is_shorts: the video's source tells; one that cannot has no shorts. */
export async function isShorts(videoId: string): Promise<boolean> {
	return (await sourceOfId(videoId)?.isShort?.(videoId)) ?? false;
}

const noPlaylist = async (playlistId: string): Promise<null> => {
	console.warn(`${playlistId}: playlist extraction is not ported to the new server yet (#113)`);
	return null;
};

export type ChannelIndexerDeps = Pick<
	DownloadJobsDeps,
	"database" | "ytdlp" | "storage" | "appDir" | "tools" | "settings"
>;

/** YoutubeChannel.build_json(upload=True) with its artwork: what web routes and tasks call to index a channel. */
export function channelIndexer(deps: ChannelIndexerDeps) {
	const thumbs = videoThumbs({ storage: deps.storage, appDir: deps.appDir, tools: deps.tools });
	const channelDeps: ChannelIndexDeps = {
		database: deps.database,
		ytdlp: deps.ytdlp,
		sizes: async () => (await deps.settings()).subscriptions,
		channelArt: (channelId, urls) => thumbs.channelArt(channelId, urls),
	};
	return {
		thumbs,
		channelDeps,
		indexChannel: async (channelId: string): Promise<void> => {
			await indexChannel(channelDeps, channelId);
		},
	};
}

/**
 * PendingList as other features queue through it (subscriptions, subscriptions): parse_url_list over parsed URLs with
 * auto_start and restore_window_ignores, returning how many rows were added.
 */
export function videoQueue(deps: DownloadJobsDeps) {
	const indexer = channelIndexer(deps);
	const { thumbs, channelDeps } = indexer;
	const pendingDeps: PendingDeps = {
		database: deps.database,
		ytdlp: deps.ytdlp,
		settings: async () => {
			const settings = await deps.settings();
			return { sleepInterval: settings.downloads.sleep_interval, sizes: settings.subscriptions };
		},
		videoThumb: (videoId, url) => thumbs.download(videoId, url),
		channel: async (channelId) => (await buildChannel(channelDeps, channelId)).data,
		describedChannel: (data) => indexDescribedChannel(channelDeps, data),
		playlist: deps.playlist ?? noPlaylist,
		isShorts: deps.isShorts ?? isShorts,
		timeZone: deps.timeZone,
	};
	return {
		...indexer,
		pendingDeps,
		queueVideos: (
			urls: readonly QueueEntry[],
			options: { autoStart: boolean; restoreWindowIgnores?: boolean },
			task?: JobContext,
		) => createPendingList(pendingDeps, options, task).parseUrlList(urls),
		/** PendingList(observe_channel=True) for one due channel check: what it added, listed and failed on. */
		observeChannel: async (urls: readonly QueueEntry[], options: { autoStart: boolean }, task?: JobContext) => {
			const pending = createPendingList(pendingDeps, { ...options, observeChannel: true }, task);
			return pending.observation(await pending.parseUrlList(urls));
		},
	};
}

export function downloadJobs(deps: DownloadJobsDeps): JobDefinition[] {
	const { thumbs, channelDeps, pendingDeps } = videoQueue(deps);
	const downloaderDeps: DownloaderDeps = {
		database: deps.database,
		ytdlp: deps.ytdlp,
		mediaDir: deps.storage.mediaDir,
		cacheDir: deps.cacheDir,
		settings: async () => (await deps.settings()).downloads,
		thumbs,
		python: deps.python,
		tools: deps.tools,
		indexChannel: (database, channelId, fallback) =>
			indexChannel({ ...channelDeps, database }, channelId, { fallback }),
		reconcileWindows: deps.reconcileWindows,
		postProcess: deps.postProcess,
	};

	const extract = defineJob(
		"extract_download",
		extractDownloadData,
		async (data, context) => {
			const libraryEntry =
				data.library && typeof data.youtube_ids === "string" ? libraryLink(data.youtube_ids, data.library.kind) : null;
			if (data.library && typeof data.youtube_ids === "string" && !libraryEntry)
				throw new Error("Invalid YouTube library link");
			const entries = libraryEntry
				? [libraryEntry]
				: typeof data.youtube_ids === "string"
					? await parseLinks(
							data.youtube_ids,
							(url) => resolveChannelId(deps.database, deps.ytdlp, url),
							resolveKindThrough(knownKind(deps.database)),
						)
					: (data.youtube_ids as unknown as ParsedUrl[]);
			const autoStart = data.auto_start ?? false;
			const added = await createPendingList(
				pendingDeps,
				{ autoStart, library: data.library, flat: data.flat ?? false, force: data.force ?? false },
				context,
			).parseUrlList(entries, data.status ?? "pending");
			if (autoStart) await deps.enqueue("download_pending", { auto_only: true });
			return queuedSummary(added);
		},
		{ positional: ["youtube_ids", "auto_start", "flat", "force", "status"] },
	);

	const download = defineJob(
		"download_pending",
		downloadPendingData,
		async (data, context) => {
			const [downloaded, failed] = await createDownloader(downloaderDeps, context).runQueue(data.auto_only ?? false, {
				reconcileRetention: data.reconcile_retention ?? true,
				retryOf: data.retry_of ?? null,
			});
			if (failed && !(await context.checkpoint())) {
				await context.progress(["Videos failed; retrying job."]);
				throw new RetryJob();
			}
			return downloadSummary(downloaded);
		},
		{ positional: ["auto_only"] },
	);

	return [extract, download];
}

/** The download_pending result: how many videos the run downloaded, nothing when none. */
export function downloadSummary(downloaded: number): string | null {
	return downloaded ? `downloaded ${countOf(downloaded, "video", "videos")}.` : null;
}

/** The extract_download result: how many videos it put in the queue, nothing when none. */
export function queuedSummary(added: number): string | null {
	return added ? `added ${countOf(added, "video", "videos")} to the queue` : null;
}
