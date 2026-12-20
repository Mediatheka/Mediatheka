import { and, eq, inArray, notInArray, sql } from "drizzle-orm";
import type { Database } from "../../shared/db/client.ts";
import { video } from "../../shared/db/schema/index.ts";
import type { JobContext, JobResult } from "../../shared/jobs/index.ts";
import { countOf } from "../../shared/lib/plural.ts";
import { truthy } from "../../shared/lib/python.ts";
import { sourceOfId } from "../../shared/sources/index.ts";
import { filmsId, playlistId as seriesPlaylist } from "../../shared/sources/youtube/library.ts";
import {
	diagnosticReason,
	NO_PODCASTS_TAB,
	type Result,
	type YtDlp,
	YtDlpAbortError,
	YtDlpProcessError,
} from "../../shared/ytdlp/index.ts";
import type { Config } from "./presets.ts";
import { subscriptionsOf } from "./presets.ts";
import { settingsOf } from "./subscribe.ts";

// django:channel/src/podcasts.py and the refresh_podcasts task of django:task/tasks.py: podcast marks from the
// playlists a creator lists on the channel's Podcasts tab (docs/subscriptions.md, Podcast detection).

export type PodcastDeps = Readonly<{
	database: Database;
	ytdlp: Pick<YtDlp, "listEntries">;
	/** Epoch seconds. */
	now?: () => number;
}>;

export type PodcastPlaylist = { id: string; title: string; video_ids: string[] };

/** ChannelListingError: a strict listing failed; only a fixed category is carried, never yt-dlp's text. */
class ListingError extends Error {
	readonly reason: string;

	constructor(reason: string) {
		super(reason);
		this.reason = reason;
		this.name = "ListingError";
	}
}

const PLAYLIST_ID = /^[A-Za-z0-9_-]+$/;

function detecting(config: Config): boolean {
	return truthy(subscriptionsOf(config).podcast_detection ?? false);
}

/**
 * listing_entries with strict: a failed or incomplete listing raises. Django's reasons: the diagnostic category of
 * yt-dlp's error, "unavailable" without one (a missing tab other than Podcasts), "incomplete" for a malformed listing.
 */
function strictEntries(listing: Awaited<ReturnType<YtDlp["listEntries"]>>) {
	if (!listing.ok) {
		const { reason, message } = listing.failure;
		if (reason === "incomplete") throw new ListingError("incomplete");
		throw new ListingError(reason === "no_tab" || !message ? "unavailable" : diagnosticReason(message));
	}
	const entries = listing.value.entries;
	if (entries.some((entry) => !entry.id)) throw new ListingError("incomplete");
	return entries;
}

function noPodcastsTab(listing: Result<unknown>): boolean {
	return !listing.ok && listing.failure.reason === "no_tab" && listing.failure.message === NO_PODCASTS_TAB;
}

/**
 * _lookup: the Podcasts tab's playlists with their videos; null when the task was stopped meanwhile or the
 * channel's source is not available.
 */
async function lookup(deps: PodcastDeps, channelId: string, task?: JobContext): Promise<PodcastPlaylist[] | null> {
	if (task && (await task.checkpoint())) return null;
	const source = sourceOfId(channelId);
	// A source that is not available here says nothing: the marks and the stored lookup stay as they are.
	if (!source) return null;
	// A source without a Podcasts tab has no podcasts.
	if (seriesPlaylist(channelId) || channelId === filmsId || !source.podcastsUrl || !source.playlistUrl) return [];
	const tab = await deps.ytdlp.listEntries(source.podcastsUrl(channelId));
	if (noPodcastsTab(tab)) return [];
	const playlists: PodcastPlaylist[] = [];
	for (const entry of strictEntries(tab)) {
		if (task && (await task.checkpoint())) return null;
		// entry.get("title", ""): a missing title is empty, a null one is incomplete.
		const title = entry.title === undefined ? "" : entry.title;
		if (!PLAYLIST_ID.test(entry.id) || typeof title !== "string") throw new ListingError("incomplete");
		const listing = await deps.ytdlp.listEntries(source.playlistUrl(entry.id));
		const videoIds = strictEntries(listing).map((item) => item.id);
		playlists.push({ id: entry.id, title, video_ids: videoIds });
	}
	return playlists;
}

/** _apply: marks exactly the channel's archived videos in the playlists and stores the lookup in its metadata. */
async function apply(deps: PodcastDeps, channelId: string, playlists: PodcastPlaylist[]): Promise<boolean> {
	const now = deps.now ?? (() => Math.trunc(Date.now() / 1000));
	return deps.database.transaction(async (tx) => {
		// Same lock as index-video's read of the lookup, so a video indexed meanwhile gets the newer marks.
		const locked = await tx.rows(sql`SELECT id FROM channel WHERE id = ${channelId} AND subscribed FOR NO KEY UPDATE`);
		if (!locked.length) return false;
		const ids = [...new Set(playlists.flatMap((playlist) => playlist.video_ids))];
		const ofChannel = eq(video.channelId, channelId);
		if (ids.length) {
			await tx.db
				.update(video)
				.set({ podcast: true })
				.where(and(ofChannel, eq(video.podcast, false), inArray(video.id, ids)));
		}
		await tx.db
			.update(video)
			.set({ podcast: false })
			.where(and(ofChannel, eq(video.podcast, true), ...(ids.length ? [notInArray(video.id, ids)] : [])));
		const podcasts = { checked_at: now(), playlists };
		await tx.rows(sql`
			UPDATE channel SET metadata = metadata || jsonb_build_object('podcasts', ${JSON.stringify(podcasts)}::jsonb)
			WHERE id = ${channelId}
		`);
		return true;
	});
}

/**
 * refresh_podcasts of one channel: with podcast detection on, looks up its Podcasts tab and applies a complete
 * result. A channel without the tab marks nothing; a failed lookup or a stop keeps the previous marks. True when
 * the marks were applied.
 */
export async function refreshChannelPodcasts(
	deps: PodcastDeps,
	channelId: string,
	config: Config,
	task?: JobContext,
): Promise<boolean> {
	if (!detecting(config)) return false;
	let playlists: PodcastPlaylist[] | null;
	try {
		playlists = await lookup(deps, channelId, task);
	} catch (error) {
		const reason =
			error instanceof ListingError || error instanceof YtDlpAbortError
				? error.reason
				: error instanceof YtDlpProcessError
					? diagnosticReason(error.message)
					: null;
		if (reason === null) throw error;
		console.warn(`Podcast lookup failed: reason=${reason}`);
		return false;
	}
	if (playlists === null || (task && (await task.checkpoint()))) return false;
	return apply(deps, channelId, playlists);
}

/** The refresh_podcasts task: one pass over the subscribed channels while podcast detection stays on. */
export async function refreshPodcasts(
	deps: PodcastDeps,
	task: JobContext,
	refreshChannel: (channelId: string, config: Config, task: JobContext) => Promise<boolean> = (id, config, context) =>
		refreshChannelPodcasts(deps, id, config, context),
): Promise<JobResult> {
	const ids = (await deps.database.rows(sql`SELECT id FROM channel WHERE subscribed ORDER BY id`)).map((row) =>
		String(row.id),
	);
	const total = ids.length;
	let refreshed = 0;
	for (const [index, channelId] of ids.entries()) {
		if (await task.checkpoint()) break;
		const config = await settingsOf(deps.database);
		if (!detecting(config)) break;
		await task.progress([`Checking channel ${index + 1}/${total} for podcasts.`], { progress: index / total });
		if (await refreshChannel(channelId, config, task)) refreshed += 1;
	}
	return podcastSummary(refreshed, total);
}

/** The task result: how many of the subscribed channels got fresh labels, the noun counted by the total. */
export function podcastSummary(refreshed: number, total: number): string {
	return `Refreshed podcast labels for ${refreshed}/${countOf(total, "channel", "channels")}.`;
}
