import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { z } from "zod";
import type { Executor } from "../../shared/db/client.ts";
import type { JobContext } from "../../shared/jobs/index.ts";
import { compareStr, truthy } from "../../shared/lib/python.ts";
import { setMessage } from "../../shared/runtime/messages.ts";
import { nextCheck } from "./channel-state.ts";
import { type CheckRecord, isoSeconds, type Prediction, type Publications, schedule } from "./check-plan.ts";
import { EFFECTIVE_POLICY } from "./check-policy.ts";
import { type Config, subscriptionsOf } from "./presets.ts";
import { channelUrls, type ScanDeps } from "./scan.ts";
import { settingsOf } from "./subscribe.ts";

// backend/download/src/subscriptions.py due_channels, ChannelSubscription.find_due, _record_check and
// _observe_auto_check: the scheduled channel pass. The dispatcher (shared/jobs/schedules.ts) files update_subscribed
// with automatic "channels" once a subscribed channel is due; this checks each due channel once and plans its next
// check: the adaptive plan under "auto", the next fixed slot otherwise.

/** Observations of completed "auto" checks stay eight days (backend/docs/channel-check-observations.md). */
export const OBSERVATION_PREFIX = "channel-check-observation:";
const OBSERVATION_SECONDS = 8 * 24 * 3600;
const HISTORY_SIZE = 128;
const SEEDED_HISTORY = 32;

/** What PendingList(observe_channel=True) saw of one channel (features/downloads createPendingList). */
export type ChannelObservation = {
	added: number;
	entries: Map<string, Record<string, unknown>[]>;
	failure: { stage: string; reason: string } | null;
	discovered: Set<string>;
};

/** Queues the videos of one due channel's URLs as an observed check; the download queue owns it. */
export type ObserveChannel = (
	urls: ScanUrl[],
	options: { autoStart: boolean },
	task?: JobContext,
) => Promise<ChannelObservation>;
type ScanUrl = Awaited<ReturnType<typeof channelUrls>>[number];

/** RollingWindow(channel_id).reconcile(entries, fetched_limit) after a successful listing; the window is metadata refresh's. */
export type ReconcileWindow = (
	channelId: string,
	entries: Record<string, unknown>[],
	fetchedLimit: number | null | undefined,
	config: Config,
	task?: JobContext,
) => Promise<void>;

export type DueDeps = ScanDeps &
	Readonly<{
		/** EnvironmentSettings.TZ: the zone of fixed policies. */
		timeZone: string;
		observeChannel: ObserveChannel;
		reconcileWindow?: ReconcileWindow;
		/** The clock of the checks (timezone.now). */
		clock?: () => Date;
	}>;

const dueRow = z.object({
	id: z.string(),
	overrides: z.unknown(),
	tabs: z.unknown(),
	state: z.unknown(),
	check_generation: z.coerce.number(),
	/** next_subscription_check as exact epoch seconds, for the compare-and-set. */
	due_epoch: z.string().nullable(),
	policy: z.string(),
});
type DueChannel = z.infer<typeof dueRow>;

/**
 * due_channels: subscribed channels whose own or inherited policy is not "off" and whose next check has come, or that
 * never had one under "auto" (fixed plans are seeded on changes and subscription), oldest due first.
 */
function dueChannels(at: Date, channelId?: string) {
	return sql`
		SELECT * FROM (
			SELECT c.id, c.overrides, c.metadata -> 'channel_tabs' AS tabs, c.subscription_schedule AS state,
				c.check_generation, c.next_subscription_check, extract(epoch FROM c.next_subscription_check)::text AS due_epoch,
				${EFFECTIVE_POLICY} AS policy
			FROM channel c WHERE c.subscribed ${channelId === undefined ? sql`` : sql`AND c.id = ${channelId}`}
		) d
		WHERE d.policy <> 'off'
			AND (d.next_subscription_check <= ${at.toISOString()}::timestamptz
				OR (d.next_subscription_check IS NULL AND d.policy = 'auto'))
		ORDER BY d.next_subscription_check, d.id
	`;
}

/** _current_plan: the channel as it was read, still subscribed and on the same plan. */
function currentPlan(channel: DueChannel) {
	return sql`id = ${channel.id} AND subscribed AND check_generation = ${channel.check_generation}
		AND extract(epoch FROM next_subscription_check) IS NOT DISTINCT FROM ${channel.due_epoch}::numeric`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** _archived_publication: an archived instant at UTC midnight is a date-only value (save_video stores dates so). */
function archivedPublication(utc: string): string {
	const [day = "", time = ""] = utc.split(" ");
	if (time === "00:00:00.000000") return day;
	return `${day}T${time.endsWith(".000000") ? time.slice(0, 8) : time}+00:00`;
}

/** datetime.fromtimestamp(seconds, UTC).isoformat(), microseconds only when non-zero. */
function isoFromTimestamp(seconds: number): string | null {
	const micros = Math.round(seconds * 1e6);
	const date = new Date(Math.floor(micros / 1000));
	const year = date.getUTCFullYear();
	if (!Number.isFinite(date.getTime()) || year < 1 || year > 9999) return null;
	const fraction = ((micros % 1e6) + 1e6) % 1e6;
	const text = date.toISOString().slice(0, 19).replace(/^\+0*/, "");
	return `${text}${fraction ? `.${String(fraction).padStart(6, "0")}` : ""}+00:00`;
}

/** _publication: the release or upload instant of a listed entry, else its upload date, else null. */
export function publication(entry: Record<string, unknown>): string | null {
	const timestamp = entry.release_timestamp || entry.timestamp;
	if (typeof timestamp === "number") {
		const iso = isoFromTimestamp(timestamp);
		if (iso) return iso;
	}
	const uploadDate = entry.upload_date;
	if (typeof uploadDate === "string" && /^[0-9]{8}$/.test(uploadDate)) {
		const [year, month, day] = [uploadDate.slice(0, 4), uploadDate.slice(4, 6), uploadDate.slice(6, 8)];
		const date = new Date(Date.UTC(Number(year), Number(month) - 1, Number(day)));
		if (Number(year) >= 1 && date.getUTCMonth() === Number(month) - 1 && date.getUTCDate() === Number(day)) {
			return `${year}-${month}-${day}`;
		}
	}
	return null;
}

/** _observe_auto_check: one expiring, sanitized row per persisted "auto" check. */
async function observeAutoCheck(
	executor: Executor,
	checkedAt: number,
	lastCheck: Record<string, unknown>,
	discovered: Publications,
): Promise<void> {
	const delays: number[] = [];
	let unknown = 0;
	let dateOnly = 0;
	let unusable = 0;
	for (const published of Object.values(discovered)) {
		if (!published) unknown += 1;
		else if (published.length === 10) dateOnly += 1;
		else {
			const delay = checkedAt - isoSeconds(published);
			if (delay < 0) unusable += 1;
			else delays.push(delay);
		}
	}
	await setMessage(
		executor,
		`${OBSERVATION_PREFIX}${randomUUID().replaceAll("-", "")}`,
		{
			checked_at: checkedAt,
			...lastCheck,
			delay_seconds: delays,
			date_only: dateOnly,
			unknown,
			unusable_exact: unusable,
		},
		OBSERVATION_SECONDS,
	);
}

const prediction = z.tuple([z.number(), z.number(), z.boolean()]).nullish();
const history = z.record(z.string(), z.string().nullable());

/** _record_check: the adaptive plan after an "auto" check, written only if the plan is still the one checked. */
async function recordCheck(
	deps: DueDeps,
	channel: DueChannel,
	observed: ChannelObservation,
	skipped: boolean,
	checkedAt: number,
	lastCheck: Record<string, unknown>,
): Promise<void> {
	const state = isRecord(channel.state) ? channel.state : {};
	const known = new Map<string, string | null>(Object.entries(state.history ? history.parse(state.history) : {}));
	if (known.size === 0) {
		const rows = await deps.database.rows(sql`
			SELECT id, to_char(published AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS.US') AS published
			FROM video WHERE channel_id = ${channel.id} AND published IS NOT NULL
			ORDER BY published DESC LIMIT ${SEEDED_HISTORY}
		`);
		for (const row of rows) known.set(String(row.id), archivedPublication(String(row.published)));
	}
	const seen = new Map<string, string | null>();
	for (const entries of observed.entries.values()) {
		for (const entry of entries) {
			if (entry.live_status === "is_upcoming" || entry.live_status === "is_live") continue;
			seen.set(String(entry.id), publication(entry));
		}
	}
	const discovered: Publications = {};
	for (const [id, published] of seen) {
		if (observed.discovered.has(id) && !known.has(id)) discovered[id] = published;
	}
	for (const [id, published] of seen) {
		const previous = known.get(id);
		if (!previous || (published && published.length >= previous.length)) known.set(id, published);
	}
	const kept = Object.fromEntries(
		[...known].sort(([, a], [, b]) => compareStr(a ?? "", b ?? "")).slice(-HISTORY_SIZE),
	) as Publications;
	const record: CheckRecord = schedule({
		checkedAt,
		history: kept,
		discovered,
		prediction: (prediction.parse(state.next_prediction) ?? null) as Prediction | null,
		failed: observed.failure !== null,
		skipped,
		channelId: channel.id,
	});
	await deps.database.transaction(async (tx) => {
		const updated = await tx.rows(sql`
			UPDATE channel SET next_subscription_check = to_timestamp(${record.next_at}),
				subscription_schedule = ${JSON.stringify({ ...record, history: kept, last_check: lastCheck })}::jsonb
			WHERE ${currentPlan(channel)}
			RETURNING id
		`);
		if (updated.length) await observeAutoCheck(tx, record.checked_at, lastCheck, discovered);
	});
}

/**
 * ChannelSubscription.find_due: checks every due channel once, each against its plan as read just before its check,
 * and returns how many videos it queued. A failed check plans a retry; follow-up work (rolling window, podcasts)
 * runs only after a successful listing.
 */
export async function findDue(deps: DueDeps, task?: JobContext): Promise<number> {
	const now = deps.clock ?? (() => new Date());
	// SubscriptionScanner.scan reports this before it hands a channel pass to find_due.
	await task?.progress(["Rescanning channels and playlists."]);
	const config = await settingsOf(deps.database);
	const autoStart = truthy(subscriptionsOf(config).auto_start ?? false);
	const due = await deps.database.rows(dueChannels(now()));
	let added = 0;
	for (const { id } of due) {
		if (task && (await task.checkpoint())) break;
		const checkedAt = now();
		const [row] = await deps.database.rows(dueChannels(checkedAt, String(id)));
		if (!row) continue;
		const channel = dueRow.parse(row);
		const urls = await channelUrls(deps, config, [channel]);
		let observed: ChannelObservation = { added: 0, entries: new Map(), failure: null, discovered: new Set() };
		if (urls.length) {
			observed = await deps.observeChannel(urls, { autoStart }, task);
			added += observed.added;
		}
		if (task && (await task.checkpoint())) break;
		const lastCheck: Record<string, unknown> = !urls.length
			? { outcome: "skipped", reason: "no_enabled_video_types" }
			: observed.failure
				? { outcome: "failed", ...observed.failure }
				: { outcome: [...observed.entries.values()].some((entries) => entries.length) ? "success" : "empty" };
		const seconds = Math.trunc(checkedAt.getTime() / 1000);
		if (channel.policy === "auto") {
			await recordCheck(deps, channel, observed, !urls.length, seconds, lastCheck);
		} else {
			const next = nextCheck(channel.policy, now(), deps.timeZone);
			await deps.database.rows(sql`
				UPDATE channel SET next_subscription_check = ${next?.toISOString() ?? null}::timestamptz,
					subscription_schedule = ${JSON.stringify({ checked_at: seconds, last_check: lastCheck })}::jsonb
				WHERE ${currentPlan(channel)}
			`);
		}
		if (!observed.failure) await afterCheck(deps, config, channel.id, urls, observed, task);
	}
	return added;
}

/** _after_check: follow-up work that needs a successful listing. */
async function afterCheck(
	deps: DueDeps,
	config: Config,
	channelId: string,
	urls: ScanUrl[],
	observed: ChannelObservation,
	task?: JobContext,
): Promise<void> {
	const entries = observed.entries.get("videos");
	if (entries !== undefined) {
		const limit = urls.find((url) => url.vid_type === "videos")?.limit;
		await deps.reconcileWindow?.(channelId, entries, limit, config, task);
	}
	// refresh_podcasts checks podcast_detection itself, as in Django.
	await deps.refreshPodcasts?.(channelId, config, task);
}
