import { createHash } from "node:crypto";
import { stat } from "node:fs/promises";
import { sql } from "drizzle-orm";
import type { Database, Executor } from "../../shared/db/client.ts";
import { catalogOf, subscribedVariants } from "../../shared/sources/index.ts";
import { mediaFile } from "../../shared/storage/storage.ts";
import type { YtDlp } from "../../shared/ytdlp/index.ts";
import { ChannelListingError, lastChannelVideos, type SubscriptionSizes } from "../channels/remote.ts";
import { VideoNotIndexedError } from "../downloads/delete-and-ignore.ts";
import { dequeuePending } from "../downloads/service.ts";
import { lockPins } from "../playlists/service.ts";
import {
	ARCHIVE_ALL,
	applyPreset,
	type Config,
	type Enqueue,
	setWindow,
	subscriptionsOf,
	WINDOW_KEYS,
	type WindowType,
} from "./presets.ts";
import {
	absent,
	deleteStaged,
	enabled,
	errorCode,
	idList,
	planWindow,
	removeStaged,
	validEntries,
	type WindowRule,
} from "./rolling-window.ts";
import { sameVariants, windowSize } from "./scan.ts";
import { settingsOf } from "./subscribe.ts";
import { windowConfig, youtubeChannel } from "./window-policy.ts";

// The retention choice of a channel's settings: a preview that counts what saving a choice does, and the
// save itself. A window deletes the counted videos at once through the rolling-window rule (planWindow) and its
// deletion (deleteStaged, files after the commit), and only when the set of videos it was confirmed with still holds.
// Only files the confirmed count found are unlinked, and a file that cannot be checked refuses the preview and the save.

export type RetentionDeps = Readonly<{
	database: Database;
	ytdlp: Pick<YtDlp, "listEntries">;
	mediaDir: string;
	enqueue: Enqueue;
	now?: () => number;
}>;

export type RetentionPreview = {
	keep_latest: number | null;
	/** Media files of the videos a window deletes at once; 0 for Keep everything. */
	delete_count: number;
	/** Videos a window removes whose media file is already missing. */
	missing_count: number;
	/** Binds the save to exactly these videos; null for Keep everything. */
	confirmation: string | null;
	/** Listed regular videos Keep everything queues because they are neither archived, queued nor ignored. */
	queue_count: number | null;
	/** Pending downloads the window would take off the queue. */
	queued_count: number;
};

export type RetentionResult = {
	keep_latest: number | null;
	/** Media files actually removed. */
	deleted: number;
	/** Videos removed from the archive, with or without a file. */
	removed: number;
	dequeued: number;
	/** Files (media and subtitles) whose unlink failed after the commit; the filesystem rescan lists them. */
	failed: number;
};

/** A refusal the caller reports with its HTTP status and message; nothing was saved. */
export class RetentionError extends Error {
	readonly status: 400 | 409 | 500 | 502;

	constructor(status: 400 | 409 | 500 | 502, message: string) {
		super(message);
		this.name = "RetentionError";
		this.status = status;
	}
}

const PENDING_MESSAGE =
	"Regular downloads of this channel are still queued, so the videos outside the window cannot be counted yet. " +
	"Save the window once they have finished or left the queue.";

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

type ChannelState = { subscribed: boolean; overrides: Record<string, unknown> };

async function channelState(executor: Executor, channelId: string, lock = false): Promise<ChannelState | null> {
	const [row] = await executor.rows(
		lock
			? sql`SELECT subscribed, overrides FROM channel WHERE id = ${channelId} FOR UPDATE`
			: sql`SELECT subscribed, overrides FROM channel WHERE id = ${channelId}`,
	);
	if (!row) return null;
	return { subscribed: row.subscribed === true, overrides: isRecord(row.overrides) ? row.overrides : {} };
}

/** A window prunes only on a subscribed channel whose corresponding tab is checked (RollingWindow.enabled). */
function prunes(config: Config, state: ChannelState, size: number, type: WindowType): boolean {
	return state.subscribed && enabled(config, { ...state.overrides, [WINDOW_KEYS[type]]: size }, type);
}

function checkType(channelId: string, type: WindowType) {
	if (type === "shorts" && !youtubeChannel(channelId)) throw new RetentionError(400, "This source has no Shorts.");
}

function listingError(type: WindowType, reason: string) {
	const label = type === "shorts" ? "Shorts" : "videos";
	return new RetentionError(502, `Could not list the channel's ${label} on YouTube (${reason}). Nothing was saved.`);
}

/** One tab, strictly: a failed lookup refuses instead of counting nothing. */
async function listUploads(
	deps: RetentionDeps,
	channelId: string,
	config: Config,
	limit: number | null,
	overrides: Record<string, unknown>,
	type: WindowType,
) {
	try {
		return await lastChannelVideos(deps.ytdlp, channelId, {
			limit,
			queryFilter: type,
			sizes: subscriptionsOf(config) as SubscriptionSizes,
			strict: true,
			// Only the variants the subscription queues count, as the window's cleanup counts them.
			variants: subscribedVariants(channelId, overrides),
		});
	} catch (error) {
		if (!(error instanceof ChannelListingError) && !youtubeChannel(channelId)) throw error;
		const reason = error instanceof ChannelListingError ? error.reason : "unavailable";
		throw listingError(type, reason);
	}
}

type Candidate = { id: string; path: string; present: boolean };

/**
 * The confirmation of a window: a digest of the window and each video it deletes with whether its media file
 * exists, so a file restored or lost since the preview changes it as much as another video does.
 */
function confirmationOf(type: WindowType, keepLatest: number, candidates: readonly Candidate[]): string {
	const videos = candidates
		.map((item) => [item.id, item.present])
		.sort(([a], [b]) => String(a).localeCompare(String(b)));
	return createHash("sha256")
		.update(JSON.stringify([type, keepLatest, videos]))
		.digest("hex");
}

/**
 * Whether a video's media file is there. Only a path that does not exist counts as missing: any other failure
 * leaves it unknown, and a count with an unknown file is neither shown nor acted on.
 */
async function exists(videoId: string, path: string, type: WindowType): Promise<boolean> {
	try {
		return (await stat(path)).isFile();
	} catch (error) {
		if (absent(error)) return false;
		const code = errorCode(error) ?? "error";
		console.error(
			`${videoId}: ${type === "shorts" ? "keep Shorts" : "keep videos"} could not check the media file (${code}): ${path}`,
		);
		throw new RetentionError(
			500,
			`Could not check the media file of ${type === "shorts" ? "Short" : "video"} ${videoId} (${code}). Nothing was saved or deleted.`,
		);
	}
}

/** Each video a window deletes with its media file, resolved inside the media folder, and whether it exists. */
async function candidatesOf(
	executor: Executor,
	mediaDir: string,
	videoIds: readonly string[],
	type: WindowType,
): Promise<Candidate[]> {
	if (!videoIds.length) return [];
	const rows = await executor.rows(sql`
		SELECT id, media_url FROM video WHERE id IN (SELECT jsonb_array_elements_text(${idList(videoIds)}::jsonb))
	`);
	return Promise.all(
		rows.map(async (row) => {
			const path = mediaFile(mediaDir, String(row.media_url));
			const id = String(row.id);
			return { id, path, present: await exists(id, path, type) };
		}),
	);
}

/** Only archived videos enter the confirmation. The queue is recounted at save time. */
async function deletions(
	executor: Executor,
	channelId: string,
	entries: readonly unknown[],
	rule: WindowRule,
	mode: "preview" | "save",
): Promise<{ stale: string[]; queued: string[] }> {
	if (!validEntries(entries)) {
		if (entries.length && youtubeChannel(channelId)) throw listingError(rule.type ?? "videos", "incomplete");
		return { stale: [], queued: [] };
	}
	const plan = await planWindow(executor, channelId, entries, rule, mode);
	if (plan.blocked) throw new RetentionError(409, PENDING_MESSAGE);
	return plan;
}

/** Listed IDs that the queue would add: not archived and without a queue row (pending or ignored). */
async function missingCount(executor: Executor, ids: readonly string[]): Promise<number> {
	if (!ids.length) return 0;
	const [row] = await executor.rows(sql`
		SELECT count(DISTINCT listed.id) AS missing
		FROM jsonb_array_elements_text(${idList(ids)}::jsonb) AS listed(id)
		WHERE NOT EXISTS (SELECT 1 FROM video WHERE video.id = listed.id)
			AND NOT EXISTS (SELECT 1 FROM download WHERE download.id = listed.id)
	`);
	return Number(row?.missing ?? 0);
}

/** What saving keepLatest (null: Keep everything) would do now; null for an unknown channel. */
export async function previewRetention(
	deps: RetentionDeps,
	channelId: string,
	keepLatest: number | null,
	type: WindowType = "videos",
): Promise<RetentionPreview | null> {
	checkType(channelId, type);
	const state = await channelState(deps.database, channelId);
	if (!state) return null;
	const config = await settingsOf(deps.database);
	if (keepLatest === null) {
		const entries = type === "shorts" ? [] : await listUploads(deps, channelId, config, null, state.overrides, type);
		const ids = entries.map((entry) => entry.id).filter((id) => typeof id === "string" && id !== "");
		return {
			keep_latest: null,
			delete_count: 0,
			missing_count: 0,
			confirmation: null,
			queue_count: await missingCount(deps.database, ids),
			queued_count: 0,
		};
	}
	const { stale, queued } = prunes(config, state, keepLatest, type)
		? await deletions(
				deps.database,
				channelId,
				await listUploads(deps, channelId, config, keepLatest, state.overrides, type),
				{
					type,
					size: keepLatest,
					overrides: state.overrides,
				},
				"preview",
			)
		: { stale: [], queued: [] };
	const candidates = await candidatesOf(deps.database, deps.mediaDir, stale, type);
	const present = candidates.filter((item) => item.present).length;
	return {
		keep_latest: keepLatest,
		delete_count: present,
		missing_count: stale.length - present,
		confirmation: confirmationOf(type, keepLatest, candidates),
		queue_count: null,
		queued_count: queued.length,
	};
}

/**
 * Saves keepLatest. A window locks the channel's row (as the cleanup does), recounts with the same rule as the
 * preview and refuses unless the videos are exactly the confirmed ones; then it stores the window and deletes those
 * videos in that transaction, and their files after the commit. Clearing a window only queues uploads for
 * regular videos. Null for an unknown channel.
 */
export async function applyRetention(
	deps: RetentionDeps,
	channelId: string,
	keepLatest: number | null,
	confirmation: string | null,
	type: WindowType = "videos",
): Promise<RetentionResult | null> {
	checkType(channelId, type);
	const config = await settingsOf(deps.database);
	if (keepLatest === null) {
		if (!(await channelState(deps.database, channelId))) return null;
		await deps.database.transaction(async (tx) => {
			if (type === "shorts") return setWindow(tx, channelId, null, type);
			await applyPreset({ executor: tx, enqueue: deps.enqueue, config }, channelId, ARCHIVE_ALL, null);
		});
		return { keep_latest: null, deleted: 0, removed: 0, failed: 0, dequeued: 0 };
	}
	const before = await channelState(deps.database, channelId);
	if (!before) return null;
	// The lookup is network work: it runs before the lock, and the locked recount decides.
	const entries = prunes(config, before, keepLatest, type)
		? await listUploads(deps, channelId, config, keepLatest, before.overrides, type)
		: null;
	const outcome = await deps.database.transaction(async (tx) => {
		// The pin lock first, then the channel row: the lock order of the cleanup and the playlist writers.
		await lockPins(tx.db);
		const state = await channelState(tx, channelId, true);
		if (!state) return null;
		if (
			catalogOf(channelId) &&
			(windowSize(before.overrides) !== windowSize(state.overrides) ||
				!sameVariants(subscribedVariants(channelId, before.overrides), subscribedVariants(channelId, state.overrides)))
		)
			throw new RetentionError(409, changedMessage(type));
		let stale: string[] = [];
		let queued: string[] = [];
		if (prunes(await windowConfig(tx, config), state, keepLatest, type)) {
			if (entries === null) throw new RetentionError(409, changedMessage(type));
			({ stale, queued } = await deletions(
				tx,
				channelId,
				entries,
				{ type, size: keepLatest, overrides: state.overrides },
				"save",
			));
		}
		const candidates = await candidatesOf(tx, deps.mediaDir, stale, type);
		if (candidates.length !== stale.length || confirmationOf(type, keepLatest, candidates) !== confirmation)
			throw new RetentionError(409, changedMessage(type));
		const found = candidates.filter((item) => item.present);
		const media = found.map((item) => item.path);
		const confirmed = new Set(found.map((item) => item.id));
		await setWindow(tx, channelId, keepLatest, type);
		const dequeued = await dequeuePending(tx, channelId, queued, type);
		try {
			const staged: string[] = [];
			for (const videoId of stale) {
				const paths = await deleteStaged(tx, deps, channelId, type, videoId);
				// A video counted as missing stages nothing: a file a download or restore puts there after the
				// recount was never confirmed, so it stays for the filesystem rescan.
				if (confirmed.has(videoId)) staged.push(...paths);
			}
			return { stale, media, staged, dequeued };
		} catch (error) {
			// Another deletion removed one of them meanwhile; the rollback keeps the window unsaved.
			if (error instanceof VideoNotIndexedError) throw new RetentionError(409, changedMessage(type));
			throw error;
		}
	});
	if (!outcome) return null;
	const { removed, failed } = await removeStaged(deps.mediaDir, channelId, outcome.staged);
	return {
		keep_latest: keepLatest,
		deleted: outcome.media.filter((path) => removed.has(path)).length,
		removed: outcome.stale.length,
		dequeued: outcome.dequeued,
		failed,
	};
}

function changedMessage(type: WindowType) {
	return `The ${type === "shorts" ? "Shorts" : "videos"} outside the window changed since they were counted. Nothing was saved or deleted. Save again to see the new count.`;
}
