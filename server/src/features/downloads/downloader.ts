import { rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { type SQL, sql } from "drizzle-orm";
import type { Database, Executor } from "../../shared/db/client.ts";
import type { JobContext } from "../../shared/jobs/index.ts";
import { durationString } from "../../shared/lib/format.ts";
import { matchChannelTitles } from "../../shared/lib/title-match.ts";
import type { TagPython } from "../../shared/media-tools/archive-tags.ts";
import type { ImageTools } from "../../shared/media-tools/image.ts";
import { type Probe, probeMedia } from "../../shared/media-tools/probe.ts";
import { QueueClaimExpired, runtimeQueue } from "../../shared/runtime/queue.ts";
import {
	type Catalog,
	type CatalogDownload,
	CatalogError,
	type CatalogVideo,
	catalogOf,
	type DownloadRefusal,
} from "../../shared/sources/index.ts";
import { copyOwner, filmsId, nativeVideo } from "../../shared/sources/youtube/library.ts";
import { allocate, readable, tryWriteLibrary } from "../../shared/storage/library.ts";
import { createStorage, mediaFile } from "../../shared/storage/storage.ts";
import type { DownloadSettings, YtDlp } from "../../shared/ytdlp/index.ts";
import { YtDlpCancelledError } from "../../shared/ytdlp/index.ts";
import type { ChannelData } from "../channels/index-channel.ts";
import { lastChannelVideos } from "../channels/remote.ts";
import { lockPins } from "../playlists/service.ts";
import { SETTINGS_DEFAULTS } from "../settings/schema.ts";
import type { WindowType } from "../subscriptions/presets.ts";
import { currentWindow, pinned, validEntries, youtubeChannel } from "../subscriptions/window-policy.ts";
import { indexVideo, SOURCE_DETAILS } from "../videos/index.ts";
import { ArchiveCoverError, ArchivePublishError, prepareArchive, publishArchive } from "./archive.ts";
import { globalTitleFilter } from "./global-filter.ts";
import { claimRunVideos, downloadable, dueRetry, finishRunVideo, ownedBy } from "./runs.ts";
import { IGNORE_GLOBAL_TITLE_FILTER, IGNORE_TITLE_FILTER } from "./schema.ts";
import {
	COLUMNS,
	type DownloadData,
	dequeuePending,
	downloadData,
	PENDING_QUEUE,
	recordDownloadFailure,
	selectRows,
} from "./service.ts";
import { createSubtitles, type Track } from "./subtitles.ts";
import type { VideoThumbs } from "./thumbnails.ts";

// django:download/src/yt_dlp_handler.py VideoDownloader and video/src/index.py index_new_video: lease the next
// pending row, download it, build and store the video document, tag the MP4 and publish it as
// <channel_id>/<video_id>.mp4. A failure stays on the pending row and the queue skips it until it is handled.
// A video of a source with a catalog is checked with the catalog first, which also names and describes it: yt-dlp
// only fetches the file. What the catalog refuses (an expired, age-restricted or geo-blocked video) fails with its
// reason but is no outage: it neither ends the run nor makes it retry.

export { RETRY_GAP_SECONDS, RETRY_PERIOD_SECONDS } from "./runs.ts";
/** This many new failures in a row look like an outage, not broken videos. */
export const MAX_CONSECUTIVE_FAILURES = 3;

/**
 * Videos whose source removes them within this horizon are downloaded before the rest of the queue, the soonest
 * end first; a later end, or none, keeps the queue's order. A week covers the Mediatheks' shorter offers without letting
 * the usual two-year ones jump ahead of everything.
 */
export const EXPIRY_HORIZON_SECONDS = 7 * 24 * 60 * 60;

/**
 * The announced end of the queued video when it is still ahead and within the horizon, else NULL (runtime queue
 * entries of PENDING_QUEUE): an offer that has ended already can no longer be saved by going first.
 */
export function expiringFirst(now: number): SQL {
	return sql`(SELECT CASE WHEN jsonb_typeof(d.metadata -> 'available_until') = 'number' THEN
			CASE WHEN (d.metadata ->> 'available_until')::numeric > ${now}
				AND (d.metadata ->> 'available_until')::numeric <= ${now + EXPIRY_HORIZON_SECONDS}
				THEN (d.metadata ->> 'available_until')::numeric END END
		FROM download d WHERE d.id = runtime_queue_entry.value)`;
}

export const CHANNEL_QUEUE = "download:channel";
export const VIDEO_QUEUE = "download:video";

export type DownloaderDeps = Readonly<{
	database: Database;
	ytdlp: Pick<YtDlp, "download" | "version" | "fetchText" | "listEntries">;
	mediaDir: string;
	cacheDir: string;
	settings: () => Promise<DownloadSettings>;
	thumbs: VideoThumbs;
	python: TagPython;
	tools: ImageTools;
	/** YoutubeChannel.build_json(upload=True, fallback=video metadata), saved through the given transaction. */
	indexChannel: (database: Database, channelId: string, fallback: Record<string, unknown>) => Promise<ChannelData>;
	/** The catalog of a video's source (shared/sources catalogOf unless given); null where yt-dlp describes it. */
	catalog?: (videoId: string) => Catalog | null;
	/** reconcile_windows after a clean manual run that downloaded something; nothing by default. */
	reconcileWindows?: (task?: JobContext) => Promise<void>;
	/** DownloadPostProcess: playlist refresh and matching; nothing by default. */
	postProcess?: (task?: JobContext) => Promise<void>;
	probe?: (path: string, options: { archived: boolean }) => Promise<Probe>;
	sleep?: (ms: number) => Promise<void>;
	random?: () => number;
	now?: () => number;
}>;

/** A transaction as the Database that indexVideo and the subtitles expect: their work joins it. */
export function joined(tx: Executor, database: Database): Database {
	return { ...tx, kind: database.kind, transaction: (work) => work(tx), close: async () => {} };
}

function typeLabel(vidType: string): string {
	const singular = vidType.replace(/s+$/, "");
	return singular.charAt(0).toUpperCase() + singular.slice(1).toLowerCase();
}

/** _build_published of a video document. */
export function buildPublished(meta: Record<string, unknown>, videoId: string): number | string {
	const timestamp = meta.timestamp;
	if (typeof timestamp === "number" && timestamp) return Math.trunc(timestamp);
	if (typeof timestamp === "string" && timestamp && Number.isFinite(Number(timestamp))) {
		return Math.trunc(Number(timestamp));
	}
	const uploadDate = meta.upload_date;
	if (typeof uploadDate !== "string" || !uploadDate) {
		throw new RangeError(`Could not extract published date for ${videoId}`);
	}
	const match = /^(\d{4})(\d{2})(\d{2})$/.exec(uploadDate);
	if (!match) throw new RangeError(`time data '${uploadDate}' does not match format '%Y%m%d'`);
	return `${match[1]}-${match[2]}-${match[3]}`;
}

/** The catalog's view of a queued video, from its queue row, which the catalog's answer is checked against. */
function queuedVideo(item: DownloadData): CatalogVideo {
	const detail = (key: string) => {
		const value = item[key];
		return typeof value === "string" || typeof value === "number" ? value : null;
	};
	const channel = { channel_id: item.channel_id, channel_name: String(item.channel_name ?? "") };
	return {
		id: item.youtube_id,
		info: {
			id: item.youtube_id,
			title: item.title,
			channel_id: channel.channel_id,
			channel: channel.channel_name,
			// The broadcast time the queue took from the catalog, for a page that no longer says it.
			...(typeof item.published === "number" && item.published ? { timestamp: item.published } : {}),
		},
		metadata: {
			description: detail("description"),
			season: detail("season"),
			episode: detail("episode"),
			// The catalog files every episode that names no variant as the standard one.
			variant: detail("variant") ?? "standard",
			available_until: detail("available_until"),
		},
		channel,
	};
}

/** Why a download task stopped early; it is not a failure of the video. */
class Interrupted extends Error {
	override name = "Interrupted";
}

export function createDownloader(deps: DownloaderDeps, task?: JobContext) {
	const pending = runtimeQueue(deps.database, PENDING_QUEUE);
	const probe = deps.probe ?? ((path, options) => probeMedia(path, options));
	const now = deps.now ?? (() => Math.trunc(Date.now() / 1000));
	const attempted = new Set<string>();
	let settings: DownloadSettings;

	async function randSleep(): Promise<void> {
		const interval = settings.sleep_interval;
		if (!interval) return;
		const low = Math.trunc(interval * 0.5);
		const high = Math.trunc(interval * 1.5);
		if (high <= low) return;
		const random = deps.random ?? Math.random;
		const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
		await sleep((low + Math.floor(random() * (high - low))) * 1000);
	}

	async function stopped(): Promise<boolean> {
		return task ? task.checkpoint() : false;
	}

	async function notify(item: DownloadData, message: string, progress: number | false = false) {
		if (!task) return;
		await task.progress([`Processing ${typeLabel(item.vid_type as string)}: ${item.title}`, message], {
			progress,
			youtubeId: item.youtube_id,
		});
	}

	function cachePath(videoId: string): string {
		return join(deps.cacheDir, "download", `${videoId}.mp4`);
	}

	/** _get_next: untried rows, retries of this job, then, in catch-up runs, failures of earlier days. */
	async function getNext(autoOnly: boolean): Promise<(DownloadData & { daily_retry: boolean }) | false> {
		const tried = [...attempted];
		const base: SQL[] = [sql`status = 'pending'`, downloadable()];
		if (tried.length > 0)
			base.push(
				sql`id NOT IN (${sql.join(
					tried.map((id) => sql`${id}`),
					sql`, `,
				)})`,
			);
		// A run works on the videos it took on when it started; only a run without a task works the whole queue.
		if (task) base.push(ownedBy(task.taskId));
		if (autoOnly) base.push(sql`metadata -> 'auto_start' = 'true'::jsonb`);
		const where = (extra: SQL) => sql`SELECT id FROM download WHERE ${sql.join([...base, extra], sql` AND `)}`;
		const passes: [SQL, boolean][] = [[where(sql`NOT (metadata ? 'message')`), false]];
		if (task && task.retryCount > 0) {
			passes.push([where(sql`metadata ? 'message' AND metadata ->> 'retry_task_id' = ${task.taskId}`), false]);
		}
		if (!autoOnly) {
			passes.push([where(dueRetry(now())), true]);
		}
		for (const [eligible, dailyRetry] of passes) {
			const next = await pending.getNext(eligible, expiringFirst(now()));
			if (!next) continue;
			const [row] = await selectRows(
				deps.database,
				sql`SELECT ${COLUMNS} FROM download WHERE id = ${next.value} AND id IN (${eligible})`,
			);
			if (!row) {
				await pending.release(next.value);
				return false;
			}
			return { ...downloadData(row), daily_retry: dailyRetry };
		}
		return false;
	}

	async function latest(channelId: string, size: number, type: WindowType): Promise<ReadonlySet<string> | null> {
		try {
			const entries = await lastChannelVideos(deps.ytdlp, channelId, {
				limit: size,
				queryFilter: type,
				sizes: SETTINGS_DEFAULTS.subscriptions,
				strict: true,
			});
			if (validEntries(entries)) return new Set(entries.slice(0, size).map((entry) => entry.id));
		} catch {
			// A failed listing cannot establish that a video is outside the window.
		}
		console.warn(`${channelId}: rolling window skipped, failed or invalid ${type} lookup`);
		return null;
	}

	async function outsideWindow(
		item: DownloadData,
		cache: Map<string, ReadonlySet<string> | null>,
		warned: Set<string>,
	): Promise<boolean> {
		const { channel_id: channelId, youtube_id: id } = item;
		const type = item.vid_type;
		if ((type !== "videos" && type !== "shorts") || !youtubeChannel(channelId)) return false;
		const sizes = SETTINGS_DEFAULTS.subscriptions;
		let size = await currentWindow(deps.database, channelId, sizes, warned, type);
		while (size !== null) {
			const limit = size;
			const key = `${channelId}:${type}:${limit}`;
			if (!cache.has(key)) {
				try {
					await pending.keepalive(id, async () => cache.set(key, await latest(channelId, limit, type)));
				} catch (error) {
					if (!(error instanceof QueueClaimExpired)) throw error;
					attempted.add(id);
					return true;
				}
			}
			const ids = cache.get(key);
			const outside = ids && !ids.has(id);
			const result = await deps.database.transaction(async (tx) => {
				if (outside) await lockPins(tx.db);
				const current = await currentWindow(tx, channelId, sizes, warned, type, true);
				// A user may have removed or ignored even an in-window video during the lookup.
				const [row] = await tx.rows(sql`
					SELECT id FROM download WHERE id = ${id} AND channel_id = ${channelId}
						AND status = 'pending' AND video_type = ${type} FOR UPDATE
				`);
				if (!row || !(await pending.renew(id, tx))) {
					attempted.add(id);
					return true;
				}
				if (current !== limit) return current;
				if (!outside || (await pinned(tx, new Set([id]))).has(id)) return false;
				await dequeuePending(tx, channelId, [id], type, pending);
				return true;
			});
			if (typeof result === "boolean") return result;
			size = result;
		}
		return false;
	}

	/**
	 * _auto_ignore: the title filters, checked right before the download. The global filter applies to every
	 * channel, indexed or not, in addition to the channel's own; it is checked first and names the reason when
	 * both match.
	 */
	async function filterDownload(item: DownloadData): Promise<"allowed" | "ignored" | "blocked"> {
		const title = item.title;
		if (!title) return "allowed";
		const [owner] = await deps.database.rows(sql`SELECT overrides FROM channel WHERE id = ${item.channel_id}`);
		const own = ((owner?.overrides ?? {}) as Record<string, unknown>).auto_ignore_filter;
		const filters = [
			{
				name: "global title filter",
				label: "global title filter",
				pattern: await globalTitleFilter(deps.database),
				reason: IGNORE_GLOBAL_TITLE_FILTER,
			},
			{ name: "channel's title filter", label: "channel title filter", pattern: own, reason: IGNORE_TITLE_FILTER },
		];
		for (const { name, label, pattern, reason } of filters) {
			if (typeof pattern !== "string" || !pattern) continue;
			try {
				const [span] = await matchChannelTitles(pattern, [title]);
				if (!span) continue;
			} catch (error) {
				const detail = error instanceof Error ? error.message : "Title matching failed";
				const message = `Check the ${name}, then retry this video. ${detail}`;
				// A filter rule is a per-item failure. An immediate job retry would see the same rule.
				await recordDownloadFailure(deps.database, item.youtube_id, message, { now: now() });
				await notify(item, message);
				return "blocked";
			}
			await deps.database.rows(sql`
				UPDATE download SET status = 'ignore',
					metadata = metadata || jsonb_build_object('ignore_reason', ${reason}::text)
				WHERE id = ${item.youtube_id}
			`);
			await notify(item, `Auto-ignored by ${label}`);
			console.log(`${item.youtube_id}: auto-ignored by ${label}`);
			return "ignored";
		}
		return "allowed";
	}

	/** record_download_failure: the row stays pending with its message; a daily retry keeps no job ID. */
	async function setDownloadError(videoId: string, message: string, dailyRetry: boolean) {
		const taskId = dailyRetry || !task ? null : task.taskId;
		await recordDownloadFailure(deps.database, videoId, message, { taskId, now: now() });
	}

	/** A failure with the source's reason: no job retry asks again, a final one no daily retry either. */
	async function refuse(item: DownloadData, refusal: DownloadRefusal): Promise<"refused"> {
		await recordDownloadFailure(deps.database, item.youtube_id, refusal.message, {
			now: now(),
			reason: refusal.refused,
		});
		await notify(item, refusal.message);
		console.warn(`Video download refused by its source: video_id=${item.youtube_id} reason=${refusal.refused}`);
		return "refused";
	}

	/**
	 * The catalog's check of a video of a source with one, null for any other: the video as it stands now, or the
	 * refusal, or a failure the catalog could not answer for (recorded like a failed download).
	 */
	async function prepare(
		item: DownloadData & { daily_retry: boolean },
	): Promise<CatalogDownload | null | "refused" | "failed"> {
		const catalog = (deps.catalog ?? catalogOf)(item.youtube_id);
		if (!catalog) return null;
		if (!catalog.download) {
			await setDownloadError(item.youtube_id, "Its source cannot download this video", item.daily_retry);
			return "failed";
		}
		let answer: CatalogDownload | DownloadRefusal;
		try {
			answer = await catalog.download(item.youtube_id, queuedVideo(item));
		} catch (error) {
			if (!(error instanceof CatalogError)) throw error;
			await setDownloadError(item.youtube_id, error.message, item.daily_retry);
			return "failed";
		}
		return "refused" in answer ? refuse(item, answer) : answer;
	}

	/**
	 * The format selection a catalog makes of the configured one, which the channel's format override replaces; the
	 * catalog reads its own overrides of the channel.
	 */
	function catalogFormat(prepared: CatalogDownload, format: string | null, overrides: Record<string, unknown>) {
		const sort = settings.format_sort ? settings.format_sort.split(",").map((part) => part.trim()) : null;
		const chosen = prepared.format(format ?? settings.format, sort, overrides);
		return { format: chosen.format, formatSort: chosen.sort, outputName: prepared.video.id, fresh: true };
	}

	/**
	 * _dl_single_vid: the yt-dlp metadata of the download, or null after recording the failure; "refused" when the
	 * catalog reads the failure as one of its refusals.
	 */
	async function downloadOne(item: DownloadData, dailyRetry: boolean, prepared: CatalogDownload | null) {
		const [owner] = await deps.database.rows(sql`SELECT overrides FROM channel WHERE id = ${item.channel_id}`);
		const overrides = (owner?.overrides ?? {}) as Record<string, unknown>;
		const format = typeof overrides.download_format === "string" ? overrides.download_format : null;
		const selection = prepared ? catalogFormat(prepared, format, overrides) : { format };
		// A file under a stored ID's name may be one an earlier attempt rejected; yt-dlp would take it as done.
		if (prepared) await rm(cachePath(item.youtube_id), { force: true });
		const controller = new AbortController();
		let lastRenew = Date.now();
		let leaseLost = false;
		let wasStopped = false;
		const result = await deps.ytdlp
			.download(item.youtube_id, {
				...selection,
				...(copyOwner(item.youtube_id) ? { outputName: item.youtube_id } : {}),
				signal: controller.signal,
				onProgress: (progress) => {
					void (async () => {
						if (await stopped()) {
							wasStopped = true;
							controller.abort();
							return;
						}
						if (Date.now() - lastRenew > 10_000) {
							lastRenew = Date.now();
							if (!(await pending.renew(item.youtube_id))) {
								leaseLost = true;
								controller.abort();
								return;
							}
						}
						await task?.progress([progress.title ?? item.title, progress.message], {
							progress: progress.fraction ?? false,
							youtubeId: copyOwner(item.youtube_id) ? item.youtube_id : (progress.videoId ?? item.youtube_id),
						});
					})().catch(() => {});
				},
			})
			.catch((error: unknown) => {
				if (error instanceof YtDlpCancelledError) {
					throw new Interrupted(leaseLost ? "Download queue lease expired" : "Download task stopped");
				}
				throw error;
			});
		if (wasStopped || leaseLost)
			throw new Interrupted(leaseLost ? "Download queue lease expired" : "Download task stopped");
		if (result.ok && Object.keys(result.value).length > 0) return result.value as Record<string, unknown>;
		const refusal = result.ok
			? null
			: prepared?.refusalOf({ message: result.failure.message, streams: result.failure.streams ?? [] });
		if (refusal) return refuse(item, refusal);
		await setDownloadError(
			item.youtube_id,
			result.ok ? "Missing download metadata" : result.failure.message,
			dailyRetry,
		);
		return null;
	}

	/** index_new_video for a download, inside the archive transaction. */
	async function indexNewVideo(
		tx: Database,
		item: DownloadData,
		downloaded: Record<string, unknown>,
		prepared: CatalogDownload | null,
	) {
		const videoId = item.youtube_id;
		const [previousRow] = await tx.rows(sql`SELECT media_url, video_type, metadata FROM video WHERE id = ${videoId}`);
		const previous = previousRow as { video_type: string; metadata: Record<string, unknown> } | undefined;
		const vidType = previous ? previous.video_type : (item.vid_type as string);
		// yt-dlp names another source's video by an ID of its own; the catalog checks it is this one and names it.
		const meta = prepared ? prepared.archiveInfo(downloaded) : downloaded;
		if (meta.id !== nativeVideo(videoId)) {
			throw new RangeError(
				`[reindex][${videoId}] got an unexpected redirect to ${String(meta.id)}, you are probably getting blocked by YT. See FAQ for more details.`,
			);
		}
		const lastRefresh = now();
		const doc: Record<string, unknown> & { youtube_id: string; channel: ChannelData } = {
			active: true,
			category: meta.categories ?? [],
			date_downloaded: lastRefresh,
			published: buildPublished(meta, videoId),
			tags: meta.tags ?? [],
			title: meta.title,
			vid_last_refresh: lastRefresh,
			vid_thumb_url: (meta.thumbnail as string | undefined) || "",
			vid_type: vidType,
			youtube_id: videoId,
			channel: undefined as unknown as ChannelData,
		};
		if (meta.description) doc.description = meta.description;
		for (const key of SOURCE_DETAILS) {
			if (prepared && Object.hasOwn(prepared.video.metadata, key)) doc[key] = prepared.video.metadata[key];
		}
		const owner = copyOwner(videoId);
		if (owner) {
			if (owner !== item.channel_id) throw new Error("Incorrect library owner");
			if (owner === filmsId) {
				doc.title = item.title;
			} else {
				doc.season = item.season;
				doc.episode = item.episode;
			}
		}
		doc.channel = await deps.indexChannel(tx, owner ?? String(meta.channel_id), meta);
		if (owner) {
			meta.channel = doc.channel.channel_name;
			meta.channel_id = owner;
			meta.title = doc.title;
			meta.uploader_id = null;
		}
		doc.media_url =
			previousRow?.media_url ??
			(await allocate(tx, deps.mediaDir, { ...doc, film_year: owner === filmsId ? item.film_year : undefined }));
		const path = cachePath(videoId);
		const probed = await probe(path, { archived: false });
		doc.player = { duration: probed.duration, duration_str: durationString(probed.duration), watched: false };
		doc.streams = probed.streams;
		doc.media_size = (await stat(path)).size;

		await deps.thumbs.download(videoId, doc.vid_thumb_url as string, { useFallback: false });
		const version = (await deps.ytdlp.version()).version;
		doc.media_size = await prepareArchive(
			{ python: deps.python, tools: deps.tools, isPlaceholder: (bytes) => deps.thumbs.isPlaceholder(bytes) },
			path,
			doc as never,
			meta,
			deps.thumbs.path(videoId),
			{ ytdlpVersion: version, requireRealCover: true },
		);
		const previousSubtitles = previous?.metadata.subtitles;
		if (Array.isArray(previousSubtitles)) doc.subtitles = previousSubtitles;
		await indexVideo(tx, doc);
		const subtitles = createSubtitles({
			database: tx,
			ytdlp: deps.ytdlp,
			mediaDir: deps.mediaDir,
			settings,
			randSleep,
		});
		const checked = await subtitles.check({
			youtubeId: videoId,
			mediaUrl: String(doc.media_url),
			title: String(doc.title),
			channel: doc.channel,
			existing: (Array.isArray(doc.subtitles) ? doc.subtitles : []) as Track[],
			meta,
		});
		if (checked.subtitles) doc.subtitles = checked.subtitles;
		if (checked.failures) doc.subtitle_failures = checked.failures;
		await indexVideo(tx, doc);
		return doc;
	}

	/** _archive_download: index, queue for post-processing, leave the queue and publish, all or nothing. */
	async function archiveDownload(item: DownloadData, meta: Record<string, unknown>, prepared: CatalogDownload | null) {
		await notify(item, "Add video metadata to index", 1);
		const named = await deps.database.transaction(async (tx) => {
			const db = joined(tx, deps.database);
			const doc = await indexNewVideo(db, item, meta, prepared);
			await runtimeQueue(tx, CHANNEL_QUEUE).add(item.channel_id, tx);
			await runtimeQueue(tx, VIDEO_QUEUE).add(item.youtube_id, tx);
			await tx.rows(sql`DELETE FROM download WHERE id = ${item.youtube_id}`);
			await notify(item, "Move downloaded file to archive");
			await publishArchive(cachePath(item.youtube_id), mediaFile(deps.mediaDir, String(doc.media_url)));
			return readable(String(doc.media_url));
		});
		if (named) await tryWriteLibrary(deps.database, createStorage(deps), item.youtube_id);
	}

	/** _process_queued_video */
	async function processQueued(
		item: DownloadData & { daily_retry: boolean },
	): Promise<"downloaded" | "failed" | "refused"> {
		console.info(`Video download started: video_id=${item.youtube_id}`);
		await notify(item, "Validate download format");
		const prepared = await prepare(item);
		if (prepared === "refused") return prepared;
		const meta = prepared === "failed" ? null : await downloadOne(item, item.daily_retry, prepared);
		if (meta === "refused") return meta;
		if (!meta || prepared === "failed") {
			console.warn(`Video download failed; queue item retained: video_id=${item.youtube_id}`);
			return "failed";
		}
		try {
			await archiveDownload(item, meta, prepared);
		} catch (error) {
			if (error instanceof Interrupted) throw error;
			// A download that was not archived, of another episode perhaps, must not be found by the next attempt.
			if (prepared) await rm(cachePath(item.youtube_id), { force: true });
			const message =
				error instanceof ArchiveCoverError || error instanceof ArchivePublishError
					? error.message
					: "Could not prepare MP4 archive metadata";
			console.warn(`${message}: video_id=${item.youtube_id}`, error);
			await setDownloadError(item.youtube_id, message, item.daily_retry);
			return "failed";
		}
		console.info(`Video download archived and indexed: video_id=${item.youtube_id}`);
		return "downloaded";
	}

	return {
		/** run_queue: downloads until nothing is left; returns [downloaded, failed]. */
		async runQueue(
			autoOnly = false,
			{ reconcileRetention = true, retryOf = null }: { reconcileRetention?: boolean; retryOf?: string | null } = {},
		): Promise<[number, number]> {
			settings = await deps.settings();
			const windows = new Map<string, ReadonlySet<string> | null>();
			const warned = new Set<string>();
			if (task) {
				await claimRunVideos(
					deps.database,
					task.taskId,
					{ autoOnly, retryOf },
					{ now: now(), resumed: task.retryCount > 0 },
				);
			}
			let downloaded = 0;
			let failed = 0;
			let consecutive = 0;
			while (true) {
				const item = await getNext(autoOnly);
				if (!item) break;
				const isStopped = await stopped();
				let outcome: "downloaded" | "ignored" | "blocked" | "refused" | "failed" | "stopped";
				try {
					if (!isStopped && (await outsideWindow(item, windows, warned))) {
						await pending.release(item.youtube_id);
						continue;
					}
					outcome = await pending.keepalive(item.youtube_id, async () => {
						if (isStopped) return "stopped";
						const filter = await filterDownload(item);
						if (filter !== "allowed") return filter;
						if (attempted.size > 0) await randSleep();
						attempted.add(item.youtube_id);
						return processQueued(item);
					});
				} catch (error) {
					await pending.release(item.youtube_id).catch(() => false);
					if (error instanceof Interrupted) {
						if (error.message === "Download task stopped") break;
					}
					throw error;
				}
				if (task && outcome !== "stopped") await finishRunVideo(deps.database, task.taskId, item.youtube_id);
				if (outcome === "downloaded" || outcome === "ignored") {
					await pending.ack(item.youtube_id);
					downloaded += outcome === "downloaded" ? 1 : 0;
					consecutive = 0;
					continue;
				}
				await pending.release(item.youtube_id);
				// A refusal is the source's answer about one video, not a sign of an outage.
				if (outcome === "blocked" || outcome === "refused") continue;
				const newFailure = !isStopped && !item.daily_retry;
				failed += newFailure ? 1 : 0;
				consecutive += newFailure ? 1 : 0;
				if (isStopped || consecutive >= MAX_CONSECUTIVE_FAILURES) break;
			}
			if (!failed && !(await stopped())) {
				if (reconcileRetention && !autoOnly && downloaded && deps.reconcileWindows) {
					await deps.reconcileWindows(task);
				}
				if (!(await stopped()) && deps.postProcess) await deps.postProcess(task);
			}
			console.info(`Download queue finished: downloaded=${downloaded} failed=${failed}`);
			return [downloaded, failed];
		},
	};
}
