import { and, eq, sql } from "drizzle-orm";
import type { Executor } from "../../shared/db/client.ts";
import { channel, video } from "../../shared/db/schema/index.ts";
import type { TaskQueue } from "../../shared/jobs/index.ts";
import { truthy } from "../../shared/lib/python.ts";
import { subscribedVariants, VARIANTS_OVERRIDE } from "../../shared/sources/index.ts";
import { playlistId } from "../../shared/sources/youtube/library.ts";

// django:channel/src/presets.py: named shortcuts over the per-channel overrides. archive_all and keep_latest only touch
// rolling_window_size; the shown preset is derived from the stored overrides, so no preset state exists. custom
// changes nothing.

export const WINDOW_KEYS = { videos: "rolling_window_size", shorts: "rolling_window_shorts_size" } as const;
export type WindowType = keyof typeof WINDOW_KEYS;

export const ARCHIVE_ALL = "archive_all";
export const KEEP_LATEST = "keep_latest";
export const CUSTOM = "custom";
export const DEFAULT_KEEP_LATEST = 30;

/** The stored application settings (AppConfig().config), read without validation as Django reads them. */
export type Config = Record<string, unknown>;

export type Enqueue = TaskQueue["enqueue"];

/**
 * Where a preset is applied: the connection or transaction, the task queue and the settings read for it. variants
 * is a variant choice saved with the preset in one request, which the preset's queueing takes instead of the
 * stored one (undefined: the stored one; null: the source's default).
 */
export type PresetContext = Readonly<{
	executor: Executor;
	enqueue: Enqueue;
	config: Config;
	variants?: readonly string[] | null;
}>;

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** config["subscriptions"], or {} where Django's .get() tolerates its absence. */
export function subscriptionsOf(config: Config): Record<string, unknown> {
	const subscriptions = config.subscriptions;
	return isRecord(subscriptions) ? subscriptions : {};
}

/** Python's dict.get(key, default): a stored null stays null. */
function get(record: Record<string, unknown>, key: string, fallback: unknown): unknown {
	return Object.hasOwn(record, key) ? record[key] : fallback;
}

/** default_preset: the global default for new subscriptions; tolerates settings stored before the keys existed. */
export function defaultPreset(config: Config): { preset: unknown; size: unknown } {
	const subscriptions = subscriptionsOf(config);
	return {
		preset: get(subscriptions, "default_preset", KEEP_LATEST),
		size: get(subscriptions, "default_keep_latest", DEFAULT_KEEP_LATEST),
	};
}

/**
 * The preset describes regular videos. The independent Shorts window and the variants a subscription
 * takes leave it unchanged.
 */
export function derivePreset(overrides: Record<string, unknown>): { preset: string; window: unknown } {
	const window = overrides.rolling_window_size ?? null;
	if (
		Object.keys(overrides).some(
			(key) => key !== WINDOW_KEYS.videos && key !== WINDOW_KEYS.shorts && key !== VARIANTS_OVERRIDE,
		)
	) {
		return { preset: CUSTOM, window };
	}
	if (window !== null) return { preset: KEEP_LATEST, window };
	return { preset: ARCHIVE_ALL, window: null };
}

/** set_window: sets or clears the rolling window of an indexed channel; nothing for one that is not indexed. */
export async function setWindow(
	executor: Executor,
	channelId: string,
	size: unknown,
	type: WindowType = "videos",
): Promise<void> {
	const key = WINDOW_KEYS[type];
	const overrides =
		size === null || size === undefined
			? sql`${channel.overrides} - ${key}::text`
			: sql`${channel.overrides} || jsonb_build_object(${key}::text, ${JSON.stringify(size)}::jsonb)`;
	await executor.db.update(channel).set({ overrides }).where(eq(channel.id, channelId));
}

/**
 * One extract_download task for the regular videos of the channel; the queue skips ignored and
 * known videos and honours auto start.
 */
async function queueVideos(
	{ executor, enqueue, config, variants: chosen }: PresetContext,
	channelId: string,
	limit: unknown = null,
): Promise<void> {
	const [row] = await executor.db
		.select({ overrides: channel.overrides })
		.from(channel)
		.where(eq(channel.id, channelId));
	const stored = isRecord(row?.overrides) ? row.overrides : {};
	const { [VARIANTS_OVERRIDE]: _stored, ...others } = stored;
	const variants = subscribedVariants(
		channelId,
		chosen === undefined ? stored : chosen === null ? others : { ...others, [VARIANTS_OVERRIDE]: chosen },
	);
	await enqueue(
		"extract_download",
		{
			// A subscription archives the variants it takes, as its checks queue them.
			youtube_ids: [{ type: "channel", url: channelId, vid_type: "videos", limit, ...(variants ? { variants } : {}) }],
			auto_start: truthy(get(subscriptionsOf(config), "auto_start", false)),
		},
		executor,
	);
}

/** apply_preset: size only matters for keep_latest, where a missing or zero size means 30. */
export async function applyPreset(
	context: PresetContext,
	channelId: string,
	preset: unknown,
	size: unknown,
): Promise<void> {
	if (preset === KEEP_LATEST) {
		const limit = truthy(size) ? size : DEFAULT_KEEP_LATEST;
		await setWindow(context.executor, channelId, limit);
		if (playlistId(channelId)) await queueVideos(context, channelId, limit);
	} else if (preset === ARCHIVE_ALL) {
		await setWindow(context.executor, channelId, null);
		await queueVideos(context, channelId);
	} else if (preset !== CUSTOM) {
		throw new Error(`invalid preset: ${String(preset)}`);
	}
}

// Sound and Shorts settings are independent of the regular subscription preset.
export function configured(overrides: unknown): boolean {
	return isRecord(overrides)
		? Object.keys(overrides).some((key) => key !== "download_audio_description" && key !== WINDOW_KEYS.shorts)
		: truthy(overrides);
}

/**
 * apply_default: the global default preset for a freshly subscribed channel. A default window deletes videos, so a
 * configured channel, or for keep_latest one that already holds videos, keeps what it has.
 */
export async function applyDefault(context: PresetContext, channelId: string): Promise<void> {
	const { db } = context.executor;
	const [row] = await db.select({ overrides: channel.overrides }).from(channel).where(eq(channel.id, channelId));
	if (!row || configured(row.overrides)) return;
	const { preset, size } = defaultPreset(context.config);
	if (preset === KEEP_LATEST) {
		const held = await db
			.select({ id: video.id })
			.from(video)
			.where(and(eq(video.channelId, channelId)))
			.limit(1);
		if (held.length) return;
	}
	await applyPreset(context, channelId, preset, size);
}
