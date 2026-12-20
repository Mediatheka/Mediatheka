import { type SQL, sql } from "drizzle-orm";
import { z } from "zod";
import type { Database } from "../../shared/db/client.ts";
import type { JobContext } from "../../shared/jobs/index.ts";
import {
	availabilitySources,
	type Catalog,
	CatalogError,
	catalogOf,
	videoUrl,
	ytdlpDescribedSources,
} from "../../shared/sources/index.ts";
import { nativeVideo } from "../../shared/sources/youtube/library.ts";
import type { YtDlp } from "../../shared/ytdlp/index.ts";
import { getSettings } from "../settings/index.ts";
import { randSleep } from "../subscriptions/scan.ts";
import { isConfirmedUnavailable } from "./gone.ts";

// django:appsettings/src/reindex.py VideoAvailability: a bounded, paced batch of active and of inactive videos is
// looked up on YouTube. Only an explicit reason deactivates an active video, only its own metadata reactivates an
// inactive one; every lookup records availability_checked_at and nothing else of the archived video changes.
// Videos of a source whose catalog answers for them (ARD, ZDF) are looked up there instead, in batches of their own, so
// an outage of one source or an invalid YouTube session leaves the other's checks as they are.

export const ACTIVE_MAX_BATCH_SIZE = 9999;
export const INACTIVE_BATCH_SIZE = 10;
// At 50 per daily run, the 314 remaining checks fit in seven runs with room for a small backlog increase.
const INACTIVE_BACKLOG_BATCH_SIZE = 50;
const INACTIVE_BACKLOG_SINCE = "2026-11-30T00:00:00+01:00";
const RECHECK_DAYS = 90;

export type AvailabilityDeps = Readonly<{
	database: Database;
	ytdlp: Pick<YtDlp, "extractInfo">;
	/** youtube_cookie_is_valid: true unless cookie import is on and the session check fails. */
	cookieValid: () => Promise<boolean>;
	now?: () => Date;
	sleep?: (ms: number) => Promise<void>;
	random?: () => number;
	/** The catalog of a video's source (shared/sources catalogOf unless given). */
	catalog?: (videoId: string) => Catalog | null;
	/** Batch sizes, smaller in tests as Django's tests patch them. */
	activeMaxBatchSize?: number;
	inactiveBatchSize?: number;
}>;

/** active_batch_size: the former refresh sweep's daily share with 20% headroom. */
export function activeBatchSize(population: number, max = ACTIVE_MAX_BATCH_SIZE): number {
	const dailyShare = Math.floor(((Math.floor(population / RECHECK_DAYS) + 1) * 6) / 5);
	return Math.min(population, dailyShare, max);
}

// The timestamp travels as PostgreSQL's text so the compare-and-set below matches it to the microsecond.
const dueRow = z.object({ id: z.string(), checked_at: z.string().nullable() });

type Due = z.infer<typeof dueRow>;
/** One source's share of a run: its active and inactive batches, and how one of its videos is looked up. */
type Cohort = {
	finish?: () => Promise<void>;
	batches: (readonly [boolean, Due[]])[];
	check: (id: string, active: boolean, last: string | null) => Promise<Outcome>;
};
/** A lookup that found an outage of its source ends that source's batches for this run. */
type Outcome = "checked" | "outage";
/** Lookups in a row that a catalog left unanswered (network, HTTP errors) before its batch ends as an outage. */
export const OUTAGE_FAILURES = 3;
type Attempt = { id: string; active: boolean; last: string | null };

/** VideoAvailability.check: returns how many videos were looked up. */
export async function checkAvailability(deps: AvailabilityDeps, task?: JobContext): Promise<number> {
	const now = deps.now ?? (() => new Date());
	const cutoff = new Date(now().getTime() - RECHECK_DAYS * 24 * 60 * 60 * 1000).toISOString();
	const cohorts: Cohort[] = [];
	if (await deps.cookieValid()) cohorts.push(await ytdlpCohort(deps, now, cutoff));
	else console.log("[availability] cookie invalid, exiting...");
	for (const source of availabilitySources()) cohorts.push(await catalogCohort(deps, now, cutoff, source.name));
	if (cohorts.every((cohort) => cohort.batches.every(([, batch]) => batch.length === 0))) return 0;
	const interval = (await getSettings(deps.database)).downloads.sleep_interval || 0;
	// rand_sleep starts at half the interval, so two seconds keep at least one second between lookups.
	const pacing = { downloads: { sleep_interval: Math.max(2, interval) } };
	// One lookup of each source in turn, so a long batch of one source does not hold up another's.
	const queues = cohorts.map((cohort) => ({
		cohort,
		items: cohort.batches.flatMap(([active, batch]) => batch.map((due) => ({ ...due, active }))),
	}));
	let checked = 0;
	while (queues.some((queue) => queue.items.length)) {
		for (const queue of queues) {
			const item = queue.items.shift();
			if (!item) continue;
			if (task && (await task.checkpoint())) return checked;
			const outcome = await queue.cohort.check(item.id, item.active, item.checked_at);
			if (outcome === "outage") queue.items.length = 0;
			else if (!queue.items.length) await queue.cohort.finish?.();
			checked += 1;
			await randSleep(deps, pacing);
		}
	}
	return checked;
}

/** The videos yt-dlp describes in the archive's IDs, checked as Django checks YouTube's. */
async function ytdlpCohort(deps: AvailabilityDeps, now: () => Date, cutoff: string): Promise<Cohort> {
	// yt-dlp's answer about a video of a source with a catalog names it by another ID and proves nothing: such
	// videos are neither checked nor counted here, so they never take a place in this batch nor lose theirs.
	const described = ytdlpDescribedSources();
	const ofChecked = described.length
		? sql`source IN (${sql.join(
				described.map((name) => sql`${name}`),
				sql`, `,
			)})`
		: sql`FALSE`;
	const [counted] = await deps.database.rows(sql`SELECT count(*)::int AS n FROM video WHERE active AND ${ofChecked}`);
	const dueVideos = async (active: boolean, due: SQL, limit: number) => {
		const rows = await deps.database.rows(sql`
			SELECT id, availability_checked_at::text AS checked_at FROM video
			WHERE active = ${active} AND ${ofChecked} AND (availability_checked_at IS NULL OR ${due})
			ORDER BY availability_checked_at ASC NULLS FIRST, id LIMIT ${limit}
		`);
		return z.array(dueRow).parse(rows);
	};
	// Both cohorts are read before a lookup can move a row between them.
	const due = sql`availability_checked_at <= ${cutoff}::timestamptz`;
	const active = await dueVideos(true, due, activeBatchSize(Number(counted?.n ?? 0), deps.activeMaxBatchSize));
	const backlog = await dueVideos(
		false,
		sql`availability_checked_at < ${INACTIVE_BACKLOG_SINCE}::timestamptz`,
		deps.inactiveBatchSize ?? INACTIVE_BACKLOG_BATCH_SIZE,
	);
	const inactive = backlog.length
		? backlog
		: await dueVideos(false, due, deps.inactiveBatchSize ?? INACTIVE_BATCH_SIZE);
	return {
		batches: [
			[true, active],
			[false, inactive],
		],
		check: async (id, active, last) => {
			await checkVideo(deps, now, id, active, last);
			return "checked";
		},
	};
}

/**
 * The videos of one source with a catalog that answers for them. Besides the regular recheck, an active video is
 * due once its announced end has passed and it was not looked up since: that is when it may have left.
 */
async function catalogCohort(deps: AvailabilityDeps, now: () => Date, cutoff: string, name: string): Promise<Cohort> {
	const at = now().toISOString();
	const ended = sql`(available_until <= ${at}::timestamptz
		AND (availability_checked_at IS NULL OR availability_checked_at < available_until))`;
	const [counted] = await deps.database.rows(sql`
		SELECT count(*)::int AS n, count(*) FILTER (WHERE ${ended})::int AS ended FROM video WHERE active AND source = ${name}
	`);
	const max = deps.activeMaxBatchSize ?? ACTIVE_MAX_BATCH_SIZE;
	const activeLimit = Math.min(max, activeBatchSize(Number(counted?.n ?? 0), max) + Number(counted?.ended ?? 0));
	const dueVideos = async (active: boolean, due: SQL, order: SQL, limit: number) =>
		z.array(dueRow).parse(
			await deps.database.rows(sql`
				SELECT id, availability_checked_at::text AS checked_at FROM video
				WHERE active = ${active} AND source = ${name} AND (availability_checked_at IS NULL OR ${due})
				ORDER BY ${order} availability_checked_at ASC NULLS FIRST, id LIMIT ${limit}
			`),
		);
	const recheck = sql`availability_checked_at <= ${cutoff}::timestamptz`;
	const active = await dueVideos(true, sql`(${recheck} OR ${ended})`, sql`${ended} DESC,`, activeLimit);
	const inactive = await dueVideos(false, recheck, sql``, deps.inactiveBatchSize ?? INACTIVE_BATCH_SIZE);
	// Unanswered lookups since the last answer. One the source fails for while it answers for the next is that
	// video's problem: its attempt is recorded, so it waits for its regular recheck instead of coming first again.
	// A run of them is an outage: the batch ends and only the first is recorded, so a run of outages pushes back
	// one video each and videos that keep failing cannot hold up the others for good.
	const unanswered: Attempt[] = [];
	const record = (attempt: Attempt) => recordAttempt(deps, now, attempt);
	const finish = async () => {
		for (const attempt of unanswered.splice(0)) await record(attempt);
	};
	return {
		finish,
		batches: [
			[true, active],
			[false, inactive],
		],
		check: async (id, active, last) => {
			if (await checkCatalogVideo(deps, now, id, active, last)) {
				await finish();
				return "checked";
			}
			unanswered.push({ id, active, last });
			if (unanswered.length < OUTAGE_FAILURES) return "checked";
			await record(unanswered[0] as Attempt);
			unanswered.length = 0;
			return "outage";
		},
	};
}

/** A lookup the source left unanswered: its time is recorded, the mark stays. */
async function recordAttempt(deps: AvailabilityDeps, now: () => Date, { id, active, last }: Attempt): Promise<void> {
	await deps.database.rows(sql`
		UPDATE video SET availability_checked_at = ${now().toISOString()}::timestamptz
		WHERE id = ${id} AND active = ${active} AND availability_checked_at IS NOT DISTINCT FROM ${last}::timestamptz
	`);
}

/**
 * One lookup in the video's catalog. Only the source's own word moves the mark: gone deactivates, offered
 * reactivates. An answer that settles nothing (incomplete or malformed) records the lookup and leaves the mark;
 * no answer (network, HTTP errors) writes nothing here and answers false.
 */
async function checkCatalogVideo(
	deps: AvailabilityDeps,
	now: () => Date,
	videoId: string,
	active: boolean,
	lastCheck: string | null,
): Promise<boolean> {
	const catalog = (deps.catalog ?? catalogOf)(videoId);
	let nextActive = active;
	try {
		if (!catalog?.availability) throw new CatalogError(`no catalog answers for ${videoId}`, "incomplete");
		nextActive = (await catalog.availability(videoId)) === "offered";
	} catch (error) {
		if (!(error instanceof CatalogError)) throw error;
		console.log(`[availability] ${videoId}: no answer (${error.reason})`);
		if (error.reason === "network" || error.reason === "http") return false;
	}
	await deps.database.rows(sql`
		UPDATE video SET availability_checked_at = ${now().toISOString()}::timestamptz, active = ${nextActive}
		WHERE id = ${videoId} AND active = ${active}
			AND availability_checked_at IS NOT DISTINCT FROM ${lastCheck}::timestamptz
	`);
	return true;
}

/** _check_video: one lookup; the row only changes when nobody else checked or toggled it meanwhile. */
async function checkVideo(
	deps: AvailabilityDeps,
	now: () => Date,
	videoId: string,
	active: boolean,
	lastCheck: string | null,
): Promise<void> {
	const info = await deps.ytdlp.extractInfo(videoUrl(videoId));
	let nextActive = active;
	if (active && !info.ok && isConfirmedUnavailable(nativeVideo(videoId), info.failure.message)) nextActive = false;
	else if (!active && info.ok && info.value.id === nativeVideo(videoId) && (info.value._type ?? "video") === "video")
		nextActive = true;
	await deps.database.rows(sql`
		UPDATE video SET availability_checked_at = ${now().toISOString()}::timestamptz, active = ${nextActive}
		WHERE id = ${videoId} AND active = ${active}
			AND availability_checked_at IS NOT DISTINCT FROM ${lastCheck}::timestamptz
	`);
}
