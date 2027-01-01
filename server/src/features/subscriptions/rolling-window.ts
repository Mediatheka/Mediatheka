import { unlink } from "node:fs/promises";
import { relative } from "node:path";
import { sql } from "drizzle-orm";
import type { Database, Executor } from "../../shared/db/client.ts";
import type { JobContext } from "../../shared/jobs/index.ts";
import { catalogOf, listedVariant, subscribedVariants } from "../../shared/sources/index.ts";
import { playlistId } from "../../shared/sources/youtube/library.ts";
import { removeEmptyFilm } from "../../shared/storage/library.ts";
import type { YtDlp } from "../../shared/ytdlp/index.ts";
import { lastChannelVideos, type SubscriptionSizes } from "../channels/remote.ts";
import { deleteAndIgnore, VideoNotIndexedError } from "../downloads/delete-and-ignore.ts";
import { joined } from "../downloads/downloader.ts";
import { IGNORE_ROLLING_WINDOW } from "../downloads/schema.ts";
import { PENDING_QUEUE } from "../downloads/service.ts";
import { lockPins } from "../playlists/service.ts";
import { type Config, subscriptionsOf, WINDOW_KEYS, type WindowType } from "./presets.ts";
import { sameVariants } from "./scan.ts";
import { enabled, idList, pinned, validEntries, windowConfig, windowSize, youtubeChannel } from "./window-policy.ts";

export { enabled, idList, pinned, validEntries };

// django:download/src/rolling_window.py: bounded per-tab retention of a subscribed channel (docs/subscriptions.md,
// Rolling window). It trusts the newest-first order of each tab, waits for pending downloads of its type, keeps
// videos of subscribed and custom playlists, and never deletes on a failed or empty lookup.

export type RollingWindowDeps = Readonly<{
	database: Database;
	ytdlp: Pick<YtDlp, "listEntries">;
	mediaDir: string;
	now?: () => number;
}>;

/** Entries of a single tab lookup the caller already made, with the limit it asked for. */
export type FetchedEntries = Readonly<{
	entries: readonly unknown[];
	fetchedLimit: unknown;
	variants?: readonly string[] | null | undefined;
}>;

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** RollingWindow.settings: the stored window only applies while the channel is subscribed. */
async function subscribedOverrides(executor: Executor, channelId: string): Promise<Record<string, unknown>> {
	const [row] = await executor.rows(sql`SELECT overrides FROM channel WHERE id = ${channelId} AND subscribed`);
	return isRecord(row?.overrides) ? row.overrides : {};
}

/**
 * RollingWindow.pending_downloads: downloads of one type the queue will still process, and the count of failed ones.
 * A failed row (metadata.message) can stay pending for good, so it must not postpone pruning.
 */
export async function pendingDownloads(
	executor: Executor,
	channelId: string,
	type: WindowType = "videos",
): Promise<{ downloadable: Set<string>; errored: number }> {
	const rows = await executor.rows(sql`
		SELECT id, metadata ? 'message' AS failed FROM download
		WHERE channel_id = ${channelId} AND status = 'pending' AND video_type = ${type}
	`);
	const downloadable = new Set<string>();
	let errored = 0;
	for (const row of rows) {
		if (row.failed === true) errored += 1;
		else downloadable.add(String(row.id));
	}
	return { downloadable, errored };
}

/**
 * Deletes and ignores videos inside a transaction, staging their file removals instead of unlinking: files go only
 * after the commit (removeStaged), so a failure rolls back rows whose files all still exist.
 */
export async function deleteStaged(
	tx: Executor,
	{ database, mediaDir, now }: RollingWindowDeps,
	channelId: string,
	type: WindowType,
	videoId: string,
): Promise<string[]> {
	const staged: string[] = [];
	await deleteAndIgnore(
		joined(tx, database),
		mediaDir,
		[videoId],
		now,
		IGNORE_ROLLING_WINDOW,
		async (path) => {
			staged.push(path);
		},
		{ channelId, videoType: type },
	);
	return staged;
}

/** The code of a filesystem error. */
export function errorCode(error: unknown): string | undefined {
	return isRecord(error) && typeof error.code === "string" ? error.code : undefined;
}

/** Only these say that a file is not there; any other failure (EACCES, EIO, …) leaves that unknown. */
export function absent(error: unknown): boolean {
	const code = errorCode(error);
	return code === "ENOENT" || code === "ENOTDIR";
}

/**
 * Unlinks staged files after their rows are committed and answers the ones it removed. A file already missing is
 * skipped; a failed unlink leaves an orphan file, logged here and reported by the filesystem rescan.
 */
export async function removeStaged(
	mediaDir: string,
	channelId: string,
	paths: readonly string[],
): Promise<{ removed: Set<string>; failed: number }> {
	const removed = new Set<string>();
	let failed = 0;
	for (const path of paths) {
		try {
			await unlink(path);
			removed.add(path);
		} catch (error) {
			if (absent(error)) continue;
			failed += 1;
			console.error(
				`${channelId}: rolling window left an orphan file, unlink failed (${errorCode(error) ?? "error"}): ${path}`,
			);
		}
	}
	for (const path of paths) await removeEmptyFilm(mediaDir, relative(mediaDir, path));
	return { removed, failed };
}

function log(channelId: string, type: WindowType, message: string): void {
	console.log(`${channelId}: rolling window ${type === "shorts" ? "Shorts " : ""}${message}`);
}

async function stopped(task?: JobContext): Promise<boolean> {
	return task !== undefined && (await task.checkpoint());
}

/** RollingWindow._fetch: one bounded flat lookup of one tab; null when it fails. */
async function fetchEntries(
	deps: RollingWindowDeps,
	channelId: string,
	config: Config,
	size: number,
	overrides: Record<string, unknown>,
	type: WindowType,
): Promise<readonly unknown[] | null> {
	try {
		return await lastChannelVideos(deps.ytdlp, channelId, {
			limit: size,
			queryFilter: type,
			sizes: subscriptionsOf(config) as SubscriptionSizes,
			// The window counts the episodes the subscription queues, as the channel check lists them.
			variants: subscribedVariants(channelId, overrides),
		});
	} catch (error) {
		log(channelId, type, `skipped, fetch failed: ${error instanceof Error ? error.message : String(error)}`);
		return null;
	}
}

/**
 * RollingWindow._prune and _prune_reused: under the channel's row lock, which saving a window also takes, the policy
 * is checked again and the candidates are recounted, so a window saved or widened meanwhile deletes nothing it would
 * keep. Files go after the commit. Null when the cleanup is skipped.
 */
async function pruneLocked(
	deps: RollingWindowDeps,
	config: Config,
	channelId: string,
	entries: readonly unknown[],
	size: number,
	variants: readonly string[] | null,
	reused: boolean,
	type: WindowType,
): Promise<{ plan: Extract<WindowPlan, { blocked: false }>; deleted: number } | null> {
	const outcome = await deps.database.transaction(async (tx) => {
		await lockPins(tx.db);
		const [row] = await tx.rows(sql`SELECT subscribed, overrides FROM channel WHERE id = ${channelId} FOR UPDATE`);
		const overrides = isRecord(row?.overrides) ? row.overrides : {};
		if (!sameVariants(variants, subscribedVariants(channelId, overrides))) {
			log(channelId, type, "skipped, subscription variants changed");
			return null;
		}
		const plan = await planWindow(tx, channelId, entries, { size, overrides, type });
		if (plan.blocked) {
			log(channelId, type, "skipped, pending downloads");
			return null;
		}
		if (row?.subscribed !== true && !reused) {
			log(channelId, type, "skipped, no longer subscribed");
			return { plan, staged: null };
		}
		if (
			row?.subscribed !== true ||
			!enabled(await windowConfig(tx, config), overrides, type) ||
			windowSize(overrides, type) !== size
		) {
			log(channelId, type, "skipped, retention policy changed");
			return { plan, staged: null };
		}
		const staged: string[] = [];
		let deleted = 0;
		for (const id of plan.stale) {
			// A changed candidate must leave neither an ignore nor playlist edits behind.
			await tx.rows(sql`SAVEPOINT prune_video`);
			try {
				staged.push(...(await deleteStaged(tx, deps, channelId, type, id)));
				deleted++;
			} catch (error) {
				if (!(error instanceof VideoNotIndexedError)) throw error;
				await tx.rows(sql`ROLLBACK TO SAVEPOINT prune_video`);
			}
			await tx.rows(sql`RELEASE SAVEPOINT prune_video`);
		}
		return { plan, staged, deleted };
	});
	if (!outcome) return null;
	if (outcome.staged === null) return { plan: outcome.plan, deleted: 0 };
	await removeStaged(deps.mediaDir, channelId, outcome.staged);
	return { plan: outcome.plan, deleted: outcome.deleted };
}

/** What a window over a valid lookup deletes, or blocked while a download it counts is queued. */
export type WindowPlan =
	| { blocked: false; archived: string[]; kept: string[]; stale: string[]; queued: string[]; errored: number }
	| { blocked: true; errored: number };

/** The window a plan is for: its size and the channel's overrides, which name the variants it keeps. */
export type WindowRule = Readonly<{ size: number; overrides: Record<string, unknown>; type?: WindowType }>;

/** A save can remove even failed downloads, but must leave a worker's live lease alone. */
async function queueForSave(
	executor: Executor,
	channelId: string,
	targets: ReadonlySet<string>,
	type: WindowType,
	lock: boolean,
) {
	const rows = await executor.rows(sql`
		SELECT d.id, q.claimed_until > now() AS leased
		FROM download d LEFT JOIN runtime_queue_entry q ON q.queue = ${PENDING_QUEUE} AND q.value = d.id
		WHERE d.channel_id = ${channelId} AND d.status = 'pending' AND d.video_type = ${type}
			AND d.id NOT IN (SELECT jsonb_array_elements_text(${idList(targets)}::jsonb))
		ORDER BY d.timestamp, d.id ${lock ? sql`FOR UPDATE OF d` : sql``}
	`);
	const pending = new Set<string>();
	const leased = new Set<string>();
	for (const row of rows) (row.leased ? leased : pending).add(String(row.id));
	if (lock && pending.size) {
		// Fence new claims and check any that won the race. Leave running workers free to renew.
		const entries = await executor.rows(sql`
			SELECT value, claimed_until > now() AS leased FROM runtime_queue_entry
			WHERE queue = ${PENDING_QUEUE} AND value IN (SELECT jsonb_array_elements_text(${idList(pending)}::jsonb))
			FOR UPDATE
		`);
		for (const entry of entries) if (entry.leased) leased.add(String(entry.value));
	}
	return { pending, leased };
}

/**
 * The one rule of which archived uploads a window deletes: those outside the newest entries of its
 * tab and in no subscribed or custom playlist. Both the cleanup and the retention preview and apply (retention.ts)
 * use it, so a confirmed count is the count this rule deletes. A channel of a catalog ranks instead
 * (catalogWindow).
 */
export async function planWindow(
	executor: Executor,
	channelId: string,
	entries: readonly unknown[],
	rule: WindowRule,
	mode: "cleanup" | "preview" | "save" = "cleanup",
): Promise<WindowPlan> {
	const type = rule.type ?? "videos";
	const trimQueue = mode !== "cleanup" && youtubeChannel(channelId);
	const ranked = playlistId(channelId)
		? await seriesWindow(executor, channelId, rule.size)
		: catalogOf(channelId)
			? await catalogWindow(executor, channelId, entries, rule)
			: null;
	const listed = youtubeChannel(channelId) ? entries.slice(0, rule.size) : entries;
	const targets = ranked?.window ?? new Set(listed.map((entry) => String((entry as Record<string, unknown>).id)));
	// The video model's ordering (newest published first, then ID) decides the deletion order.
	const archived =
		ranked?.archived ??
		(
			await executor.rows(sql`
				SELECT id FROM video WHERE channel_id = ${channelId} AND video_type = ${type} ORDER BY published DESC, id
			`)
		).map((row) => String(row.id));
	const queue = trimQueue ? await queueForSave(executor, channelId, targets, type, mode === "save") : null;
	const { downloadable: pending, errored } = queue
		? { downloadable: queue.pending, errored: 0 }
		: await pendingDownloads(executor, channelId, type);
	const pins = await pinned(executor, new Set([...archived, ...pending]));
	// A queued playlist video outside the window fills no window slot.
	if (!queue && [...pending].some((id) => !pins.has(id) || targets.has(id))) return { blocked: true, errored };
	const outsideWindow = (id: string) => !targets.has(id) && !queue?.leased.has(id);
	const outside = archived.filter(outsideWindow);
	return {
		blocked: false,
		archived,
		kept: outside.filter((id) => pins.has(id)),
		stale: outside.filter((id) => !pins.has(id)),
		queued: queue ? [...pending].filter((id) => outsideWindow(id) && !pins.has(id)) : [],
		errored,
	};
}

// Only numbered, archived episodes can prove that another episode is older.
async function seriesWindow(executor: Executor, channelId: string, size: number) {
	const rows = await executor.rows(
		sql`SELECT id FROM video WHERE channel_id=${channelId} AND episode IS NOT NULL ORDER BY published DESC NULLS LAST, episode DESC`,
	);
	const archived = rows.map((row) => String(row.id));
	return { archived, window: new Set(archived.slice(0, size)) };
}

/**
 * The window of a catalog's channel. Its listing shrinks as offers end, so an episode missing from it, or marked
 * gone, is not older for that: the window is the newest size episodes of the variants the subscription takes, by
 * broadcast time, among the archived ones and the listed ones together. Only archived episodes of those variants
 * that rank behind it can be deleted, so a deletion always has size newer episodes to show for it; episodes of
 * other variants (added by hand) and archived ones without a broadcast time are never candidates.
 */
async function catalogWindow(
	executor: Executor,
	channelId: string,
	entries: readonly unknown[],
	{ size, overrides }: WindowRule,
): Promise<{ window: Set<string>; archived: string[] }> {
	const variants = subscribedVariants(channelId, overrides);
	const rows = await executor.rows(sql`
		SELECT id, variant, extract(epoch FROM published)::float8 AS published FROM video
		WHERE channel_id = ${channelId} AND video_type = 'videos' ORDER BY published DESC, id
	`);
	const times = new Map<string, number>();
	for (const entry of entries) {
		const { id, timestamp } = entry as Record<string, unknown>;
		if (typeof timestamp === "number" && Number.isFinite(timestamp)) times.set(String(id), timestamp);
	}
	const archived: string[] = [];
	for (const row of rows) {
		if (variants !== null && !variants.includes(listedVariant(channelId, String(row.variant)))) continue;
		if (row.published === null) continue;
		archived.push(String(row.id));
		times.set(String(row.id), Number(row.published));
	}
	const ranking = [...times].sort(([a, at], [b, bt]) => bt - at || (a < b ? -1 : a > b ? 1 : 0));
	return { window: new Set(ranking.slice(0, size).map(([id]) => id)), archived };
}

/**
 * RollingWindow.reconcile of one channel: prunes archived uploads outside the newest N of one tab,
 * unless the lookup failed or came back empty, a download of its type is still pending, or the task was stopped. With
 * fetched entries (the due-channel check), they replace the lookup if they were fetched with the current N, and the
 * deletion runs under a lock on the channel's policy. Writes one outcome line.
 */
export async function reconcileWindow(
	deps: RollingWindowDeps,
	channelId: string,
	config: Config,
	task?: JobContext,
	fetched?: FetchedEntries,
	type: WindowType = "videos",
): Promise<void> {
	if (type === "shorts" && !youtubeChannel(channelId)) return;
	const settings = await subscribedOverrides(deps.database, channelId);
	if (!enabled(config, settings, type)) {
		log(channelId, type, "skipped, disabled");
		return;
	}
	if (await stopped(task)) {
		log(channelId, type, "skipped, stopped");
		return;
	}
	const size = windowSize(settings, type) as number;
	let entries: readonly unknown[];
	if (fetched) {
		if (fetched.fetchedLimit !== size) {
			log(channelId, type, "skipped, stale fetch limit");
			return;
		}
		entries = fetched.entries;
	} else {
		const found = await fetchEntries(deps, channelId, config, size, settings, type);
		if (found === null) return;
		entries = found;
	}
	if (!validEntries(entries)) {
		log(channelId, type, "skipped, empty or invalid fetch");
		return;
	}
	if (await stopped(task)) {
		log(channelId, type, "skipped, stopped");
		return;
	}
	const variants = fetched ? (fetched.variants ?? null) : subscribedVariants(channelId, settings);
	const pruned = await pruneLocked(deps, config, channelId, entries, size, variants, fetched !== undefined, type);
	if (!pruned) return;
	const { archived, kept, errored } = pruned.plan;
	log(
		channelId,
		type,
		`size=${size} fetched=${entries.length} archived=${archived.length} pinned=${kept.length} deleted=${pruned.deleted}` +
			(errored ? ` errored=${errored}` : ""),
	);
}

/** The errors reconcile_windows reports for one channel and goes on with the next (ValueError, TypeError, OSError). */
function refusal(error: unknown): error is Error {
	return (
		error instanceof RangeError ||
		error instanceof TypeError ||
		error instanceof VideoNotIndexedError ||
		(error instanceof Error && "syscall" in error)
	);
}

/**
 * reconcile_windows: after a manual subscription scan and a clean manual download run, every subscribed channel
 * with a stored window reconciles it with its own lookup.
 */
export async function reconcileWindows(deps: RollingWindowDeps, config: Config, task?: JobContext): Promise<void> {
	const channels = await deps.database.rows(sql`
		SELECT id, overrides FROM channel WHERE subscribed AND
			(overrides ->> 'rolling_window_size' IS NOT NULL OR overrides ->> 'rolling_window_shorts_size' IS NOT NULL)
		ORDER BY name, id
	`);
	for (const row of channels) {
		const channelId = String(row.id);
		if (!isRecord(row.overrides)) continue;
		for (const type of ["videos", "shorts"] as const) {
			if (row.overrides[WINDOW_KEYS[type]] == null) continue;
			try {
				await reconcileWindow(deps, channelId, config, task, undefined, type);
			} catch (error) {
				if (!refusal(error)) throw error;
				console.log(`${channelId}: rolling cleanup refused: ${error.message}`);
			}
		}
	}
}
