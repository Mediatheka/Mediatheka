import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { z } from "zod";
import type { Executor } from "../../shared/db/client.ts";
import type { JobContext } from "../../shared/jobs/index.ts";
import { compareStr, truthy } from "../../shared/lib/python.ts";
import { setMessage } from "../../shared/runtime/messages.ts";
import type { ListingCursor } from "../../shared/sources/index.ts";
import { lockedDownloadIds } from "../downloads/runs.ts";
import { nextCheck } from "./channel-state.ts";
import { type CheckRecord, isoSeconds, type Prediction, type Publications, schedule } from "./check-plan.ts";
import { EFFECTIVE_POLICY } from "./check-policy.ts";
import { type Config, type Enqueue, subscriptionsOf, type WindowType } from "./presets.ts";
import { catalogPass, channelUrls, nextPass, type ScanDeps, storedPass } from "./scan.ts";
import { settingsOf } from "./subscribe.ts";
import { youtubeChannel } from "./window-policy.ts";

// django:download/src/subscriptions.py due_channels, ChannelSubscription.find_due, _record_check and
// _observe_auto_check: the scheduled channel pass. The dispatcher (shared/jobs/schedules.ts) files update_subscribed
// with automatic "channels" once a subscribed channel is due; this checks each due channel once and plans its next
// check: the adaptive plan under "auto", the next fixed slot otherwise.

/** Observations of completed "auto" checks stay eight days (docs/channel-check-observations.md). */
export const OBSERVATION_PREFIX = "channel-check-observation:";
const OBSERVATION_SECONDS = 8 * 24 * 3600;
const HISTORY_SIZE = 128;
const SEEDED_HISTORY = 32;

/** What PendingList(observe_channel=True) saw of one channel (features/downloads createPendingList). */
export type ChannelObservation = {
	added: number;
	entries: Map<string, Record<string, unknown>[]>;
	failure: { stage: string; reason: string } | null;
	failedTabs?: ReadonlySet<string>;
	discovered: Set<string>;
	/** Where a catalog channel's bounded check ended (ListingCheck.cursor); absent when none ran. */
	cursor?: ListingCursor | null;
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
	variants?: readonly string[] | null,
	type?: WindowType,
) => Promise<void>;

export type DueDeps = ScanDeps &
	Readonly<{
		/** EnvironmentSettings.TZ: the zone of fixed policies. */
		timeZone: string;
		observeChannel: ObserveChannel;
		reconcileWindow?: ReconcileWindow;
		/** The clock of the checks (timezone.now). */
		clock?: () => Date;
		/** Starts the download run of queued episodes that would expire before the next check. */
		enqueue?: Enqueue;
	}>;

/** How long before its announced end a queued episode should be downloaded, so a busy queue still makes it. */
export const EXPIRY_LEAD_SECONDS = 12 * 3600;
// An episode expiring within the lead still gets checks, but not more often than this.
const EXPIRY_MIN_GAP_SECONDS = 3600;

type Expiry = { id: string; until: number; autoStart: boolean };

/**
 * The announced ends of this channel's episodes that wait in the queue to be downloaded, soonest first: pending,
 * not failed, an end still ahead. Only sources with an end date (the Mediatheks' available_until) have any.
 */
async function queuedExpiries(executor: Executor, channelId: string, now: number): Promise<Expiry[]> {
	const rows = await executor.rows(sql`
		SELECT id, until, auto_start FROM (
			SELECT id, metadata -> 'auto_start' = 'true'::jsonb AS auto_start,
				CASE WHEN jsonb_typeof(metadata -> 'available_until') = 'number'
					THEN (metadata ->> 'available_until')::numeric END AS until
			FROM download WHERE channel_id = ${channelId} AND status = 'pending' AND NOT (metadata ? 'message')
		) d
		WHERE until > ${now} ORDER BY until, id
	`);
	return rows.map((row) => ({ id: String(row.id), until: Number(row.until), autoStart: row.auto_start === true }));
}

/**
 * The next check, moved before the earliest end of a queued episode (less the lead) when the plan would wait past
 * it, but never sooner than the minimum gap: however many episodes end close together, an expiry adds at most one
 * check an hour to a channel. An episode ending within the gap was hurried by this check already.
 */
export function boundByExpiry(next: number, expiries: readonly Expiry[], now: number): number {
	const earliest = expiries[0]?.until;
	if (earliest === undefined) return next;
	const latest = earliest - EXPIRY_LEAD_SECONDS;
	if (latest >= next) return next;
	return Math.min(next, Math.max(latest, now + EXPIRY_MIN_GAP_SECONDS));
}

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
	expiries: readonly Expiry[],
	pass: Record<string, unknown>,
): Promise<number> {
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
	const planned: CheckRecord = schedule({
		checkedAt,
		history: kept,
		discovered,
		prediction: (prediction.parse(state.next_prediction) ?? null) as Prediction | null,
		failed: observed.failure !== null,
		skipped,
		channelId: channel.id,
	});
	const bounded = boundByExpiry(planned.next_at, expiries, checkedAt);
	const record: CheckRecord = bounded < planned.next_at ? { ...planned, next_at: bounded, reason: "expiry" } : planned;
	await deps.database.transaction(async (tx) => {
		const updated = await tx.rows(sql`
			UPDATE channel SET next_subscription_check = to_timestamp(${record.next_at}),
				subscription_schedule = ${JSON.stringify({ ...record, history: kept, last_check: lastCheck, ...pass })}::jsonb
			WHERE ${currentPlan(channel)}
			RETURNING id
		`);
		if (updated.length) await observeAutoCheck(tx, record.checked_at, lastCheck, discovered);
	});
	return planned.next_at;
}

/**
 * ChannelSubscription.find_due: checks every due channel once, each against its plan as read just before its check,
 * and returns how many videos it queued. A failed check plans a retry. Each window can still
 * use a successful listing of its own tab.
 */
export async function findDue(deps: DueDeps, task?: JobContext): Promise<number> {
	const now = deps.clock ?? (() => new Date());
	// SubscriptionScanner.scan reports this before it hands a channel pass to find_due.
	await task?.progress(["Checking channels and playlists."]);
	const config = await settingsOf(deps.database);
	const autoStart = truthy(subscriptionsOf(config).auto_start ?? false);
	const due = await deps.database.rows(dueChannels(now()));
	let added = 0;
	let urgent = 0;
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
		const expiries = await queuedExpiries(deps.database, channel.id, seconds);
		// A catalog channel's pass goes on where this check ended; a failed check leaves it where it was.
		const catalog = catalogPass(channel.id, channel.state, isRecord(channel.overrides) ? channel.overrides : {});
		const pass =
			catalog && !observed.failure && observed.cursor !== undefined
				? nextPass(catalog, observed.cursor)
				: storedPass(channel.state);
		let planned: number | null;
		if (channel.policy === "auto") {
			planned = await recordCheck(deps, channel, observed, !urls.length, seconds, lastCheck, expiries, pass);
		} else {
			const fixed = nextCheck(channel.policy, now(), deps.timeZone);
			planned = fixed === null ? null : fixed.getTime() / 1000;
			const next = planned === null ? null : new Date(boundByExpiry(planned, expiries, seconds) * 1000);
			await deps.database.rows(sql`
				UPDATE channel SET next_subscription_check = ${next?.toISOString() ?? null}::timestamptz,
					subscription_schedule = ${JSON.stringify({ checked_at: seconds, last_check: lastCheck, ...pass })}::jsonb
				WHERE ${currentPlan(channel)}
			`);
		}
		// Keep the retry for a failed check, but reuse complete listings from the other YouTube tabs.
		if (observed.failure && (!youtubeChannel(channel.id) || !observed.failedTabs?.size)) continue;
		if (!observed.failure) urgent += await hurry(deps, expiries, planned, Math.trunc(now().getTime() / 1000));
		await afterCheck(deps, config, channel, urls, observed, task);
	}
	// A run the job starts anyway for what this pass queued takes the hurried episodes too; episodes hurried by an
	// earlier check are in the run that check started.
	if (urgent && !(added && autoStart)) await deps.enqueue?.("download_pending", { auto_only: true });
	return added;
}

/**
 * Queued episodes that would expire before the next check (with the lead) go into the next automatic download
 * run, so waiting for a check or a scheduled run cannot lose them; the queue's order already puts them first.
 * Each is one conditional update: a row ignored, failed or refused since it was read, or already in automatic
 * runs, stays as it is. Answers how many were newly moved.
 */
async function hurry(deps: DueDeps, expiries: readonly Expiry[], planned: number | null, now: number): Promise<number> {
	const urgent = expiries
		.filter((expiry) => !expiry.autoStart && (planned === null || expiry.until - EXPIRY_LEAD_SECONDS <= planned))
		.map((expiry) => expiry.id);
	if (!urgent.length) return 0;
	const ids = lockedDownloadIds(sql`
		id IN (SELECT jsonb_array_elements_text(${JSON.stringify(urgent)}::jsonb))
			AND status = 'pending' AND NOT (metadata ? 'message') AND NOT (metadata ? 'failure_reason')
			AND metadata -> 'auto_start' IS DISTINCT FROM 'true'::jsonb
			AND jsonb_typeof(metadata -> 'available_until') = 'number'
			AND (metadata ->> 'available_until')::numeric > ${now}
	`);
	const moved = await deps.database.rows(sql`
		UPDATE download SET metadata = metadata || '{"auto_start": true}'::jsonb
		WHERE id IN (${ids}) RETURNING id
	`);
	return moved.length;
}

/** _after_check: follow-up work that needs a successful listing. */
async function afterCheck(
	deps: DueDeps,
	config: Config,
	channel: DueChannel,
	urls: ScanUrl[],
	observed: ChannelObservation,
	task?: JobContext,
): Promise<void> {
	const channelId = channel.id;
	for (const type of ["videos", "shorts"] as const) {
		const entries = observed.entries.get(type);
		if (!entries || observed.failedTabs?.has(type)) continue;
		if (type === "shorts" && (!isRecord(channel.overrides) || channel.overrides.rolling_window_shorts_size == null))
			continue;
		const url = urls.find((url) => url.vid_type === type);
		try {
			await deps.reconcileWindow?.(channelId, entries, url?.limit, config, task, url?.variants, type);
		} catch (error) {
			if (!(error instanceof RangeError)) throw error;
			console.warn(`${channelId}: rolling cleanup refused: ${error.message}`);
		}
	}
	if (observed.failure) return;
	// refresh_podcasts checks podcast_detection itself, as in Django.
	await deps.refreshPodcasts?.(channelId, config, task);
}
