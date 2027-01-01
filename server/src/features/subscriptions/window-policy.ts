import { sql } from "drizzle-orm";
import type { Executor } from "../../shared/db/client.ts";
import { sourceOfId, youtube } from "../../shared/sources/index.ts";
import { internalId } from "../../shared/sources/youtube/library.ts";
import type { SubscriptionSizes } from "../channels/remote.ts";
import { type Config, subscriptionsOf } from "./presets.ts";

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** rolling_window.window_size: a stored window is an integer from 1 to 2147483647 or nothing. */
export function windowSize(overwrites: Record<string, unknown>): number | null {
	const value = overwrites.rolling_window_size ?? null;
	if (value === null) return null;
	if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > 2147483647) {
		// RangeError stands for ValueError: reconcile_windows refuses that channel's cleanup and goes on.
		throw new RangeError("rolling_window_size must be 1–2147483647 (integer) or null");
	}
	return value;
}

/** Python's x != 0, which False also fails. */
function nonZero(value: unknown): boolean {
	return value !== 0 && value !== false;
}

/** RollingWindow.enabled: a window is set and the regular-video page size is not 0. */
export function enabled(config: Config, overrides: Record<string, unknown>): boolean {
	if (windowSize(overrides) === null) return false;
	const depth = overrides.subscriptions_channel_size ?? subscriptionsOf(config).channel_size;
	return nonZero(depth);
}

/** Only ordinary YouTube channels rank videos by their position on the Videos tab. */
export function youtubeChannel(channelId: string): boolean {
	return sourceOfId(channelId) === youtube && !internalId(channelId);
}

export async function currentWindow(
	executor: Executor,
	channelId: string,
	sizes: SubscriptionSizes,
	warned: Set<string>,
	lock = false,
): Promise<number | null> {
	const [row] = await executor.rows(sql`
		SELECT subscribed, overrides, (SELECT sections -> 'subscriptions' FROM app_settings WHERE id = 1) AS subscriptions
		FROM channel WHERE id = ${channelId} ${lock ? sql`FOR UPDATE` : sql``}
	`);
	if (!row?.subscribed || !isRecord(row.overrides)) return null;
	const config = { subscriptions: row.subscriptions ?? sizes };
	try {
		return enabled(config, row.overrides) ? windowSize(row.overrides) : null;
	} catch (error) {
		if (!(error instanceof RangeError)) throw error;
		if (!warned.has(channelId)) {
			console.warn(`${channelId}: rolling window skipped, ${error.message}`);
			warned.add(channelId);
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

/** RollingWindow._valid_entries: a non-empty lookup whose every entry has an ID. */
export function validEntries(entries: readonly unknown[]): boolean {
	return (
		entries.length > 0 && entries.every((entry) => isRecord(entry) && typeof entry.id === "string" && entry.id !== "")
	);
}
