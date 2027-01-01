import { sql } from "drizzle-orm";
import type { Executor } from "../../shared/db/client.ts";
import { sourceOfId, youtube } from "../../shared/sources/index.ts";
import { internalId } from "../../shared/sources/youtube/library.ts";
import type { SubscriptionSizes } from "../channels/remote.ts";
import { type Config, subscriptionsOf, WINDOW_KEYS, type WindowType } from "./presets.ts";

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function validWindowSize(value: unknown): value is number {
	return typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= 2147483647;
}

/** rolling_window.window_size: a stored window is an integer from 1 to 2147483647 or nothing. */
export function windowSize(overwrites: Record<string, unknown>, type: WindowType = "videos"): number | null {
	const key = WINDOW_KEYS[type];
	const value = overwrites[key] ?? null;
	if (value === null) return null;
	if (!validWindowSize(value)) {
		// RangeError stands for ValueError: reconcile_windows skips only this window.
		throw new RangeError(`${key} must be 1–2147483647 (integer) or null`);
	}
	return value;
}

/** Python's x != 0, which False also fails. */
function nonZero(value: unknown): boolean {
	return value !== 0 && value !== false;
}

/** RollingWindow.enabled: a window is set and the corresponding page size is not 0. */
export function enabled(config: Config, overrides: Record<string, unknown>, type: WindowType = "videos"): boolean {
	if (windowSize(overrides, type) === null) return false;
	const depth =
		type === "shorts"
			? (overrides.subscriptions_shorts_channel_size ?? subscriptionsOf(config).shorts_channel_size)
			: (overrides.subscriptions_channel_size ?? subscriptionsOf(config).channel_size);
	return nonZero(depth);
}

/** Only ordinary YouTube channels rank videos by their position on the corresponding tab. */
export function youtubeChannel(channelId: string): boolean {
	return sourceOfId(channelId) === youtube && !internalId(channelId);
}

/** Read again after the channel lock, since global settings can change during the listing. */
export async function windowConfig(executor: Executor, fallback: Config): Promise<Config> {
	const [row] = await executor.rows(
		sql`SELECT sections -> 'subscriptions' AS subscriptions FROM app_settings WHERE id = 1`,
	);
	return row?.subscriptions ? { subscriptions: row.subscriptions } : fallback;
}

export async function currentWindow(
	executor: Executor,
	channelId: string,
	sizes: SubscriptionSizes,
	warned: Set<string>,
	type: WindowType,
	lock = false,
): Promise<number | null> {
	const [row] = await executor.rows(sql`
		SELECT subscribed, overrides
		FROM channel WHERE id = ${channelId} ${lock ? sql`FOR UPDATE` : sql``}
	`);
	if (!row?.subscribed || !isRecord(row.overrides) || row.overrides[WINDOW_KEYS[type]] == null) return null;
	const config = await windowConfig(executor, { subscriptions: sizes });
	try {
		return enabled(config, row.overrides, type) ? windowSize(row.overrides, type) : null;
	} catch (error) {
		if (!(error instanceof RangeError)) throw error;
		const key = `${channelId}:${type}`;
		if (!warned.has(key)) {
			console.warn(`${channelId}: rolling window skipped, ${error.message}`);
			warned.add(key);
		}
		return null;
	}
}

/** RollingWindow.pinned: subscribed and custom playlists keep their videos; playlists that are only indexed pin nothing. */
export async function pinned(executor: Executor, videoIds: ReadonlySet<string>): Promise<Set<string>> {
	if (!videoIds.size) return new Set();
	const rows = await executor.rows(sql`
		SELECT DISTINCT entry.video_id FROM playlist_entry entry JOIN playlist ON playlist.id = entry.playlist_id
		WHERE (playlist.subscribed OR playlist.playlist_type = 'custom')
			AND entry.video_id IN (SELECT jsonb_array_elements_text(${idList(videoIds)}::jsonb))
	`);
	return new Set(rows.map((row) => String(row.video_id)));
}

/** A list of IDs as one bound JSON parameter: a channel's videos can outnumber PostgreSQL's 65,535 parameters. */
export function idList(ids: Iterable<string>): string {
	return JSON.stringify([...ids]);
}

export function validEntry(entry: unknown): boolean {
	return isRecord(entry) && typeof entry.id === "string" && entry.id.trim() !== "";
}

/** RollingWindow._valid_entries: a non-empty lookup whose every entry has an ID. */
export function validEntries(entries: readonly unknown[]): boolean {
	return entries.length > 0 && entries.every(validEntry);
}
