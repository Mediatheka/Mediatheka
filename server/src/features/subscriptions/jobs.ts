import { sql } from "drizzle-orm";
import type { Database } from "../../shared/db/client.ts";
import { defineJob, type JobContext, type JobDefinition } from "../../shared/jobs/index.ts";
import { countOf } from "../../shared/lib/plural.ts";
import type { ResolveChannel } from "../../shared/lib/url-parser.ts";
import { sourceOfId } from "../../shared/sources/index.ts";
import { filmsId, playlistId as seriesPlaylist } from "../../shared/sources/youtube/library.ts";
import type { YtDlp } from "../../shared/ytdlp/index.ts";
import { keepPlaylistArt, type PlaylistArt, refreshPlaylist } from "../playlists/index.ts";
import { indexPlaylistsData } from "../tasks/jobs/index-playlists.ts";
import { refreshPodcastsData } from "../tasks/jobs/refresh-podcasts.ts";
import { subscribeToData } from "../tasks/jobs/subscribe-to.ts";
import { updateSubscribedData } from "../tasks/jobs/update-subscribed.ts";
import type { IndexChannel } from "./channel-state.ts";
import { findDue, type ObserveChannel, type ReconcileWindow } from "./due.ts";
import { refreshChannelPodcasts, refreshPodcasts } from "./podcasts.ts";
import { type Enqueue, subscriptionsOf } from "./presets.ts";
import { randSleep, type ScanDeps, scanSubscriptions } from "./scan.ts";
import { type QueueVideos, settingsOf, subscriptionHandler } from "./subscribe.ts";

// The update_subscribed, subscribe_to, index_playlists and refresh_podcasts handlers with what they need
// (django:task/tasks.py); the worker swaps them in for the "not ported" definitions of features/tasks, which keep
// names, schemas and arguments.

export type SubscriptionJobsDeps = Readonly<{
	database: Database;
	enqueue: Enqueue;
	/** EnvironmentSettings.TZ, for the fixed channel check plans. */
	timeZone: string;
	ytdlp: Pick<YtDlp, "extractInfo" | "listEntries">;
	resolveChannel: ResolveChannel;
	indexChannel: IndexChannel;
	queueVideos: QueueVideos;
	/** PendingList(observe_channel=True) of one due channel check (features/downloads videoQueue). */
	observeChannel: ObserveChannel;
	channelTabs: ScanDeps["channelTabs"];
	playlistArt?: PlaylistArt;
	reconcileWindows?: ScanDeps["reconcileWindows"];
	/** The podcast lookup of one channel; refreshChannelPodcasts over deps.ytdlp unless given. */
	refreshPodcasts?: ScanDeps["refreshPodcasts"];
	/** The rolling window of one channel after its due check; metadata refresh's. */
	reconcileWindow?: ReconcileWindow;
	clock?: () => Date;
	sleep?: ScanDeps["sleep"];
	random?: ScanDeps["random"];
}>;

/**
 * YoutubeChannel.index_channel_playlists: indexes every playlist the channel owns that holds an archived video. A
 * playlist that fails is reported and skipped.
 */
async function indexChannelPlaylists(deps: SubscriptionJobsDeps, channelId: string, task: JobContext): Promise<null> {
	if (seriesPlaylist(channelId) || channelId === filmsId) return null;
	console.log(`${channelId}: index all playlists`);
	const [row] = await deps.database.rows(sql`SELECT name FROM channel WHERE id = ${channelId}`);
	if (!row) throw new Error(`channel ${channelId} is not indexed`);
	const name = String(row.name);
	await task.progress([`${name}: Looking for Playlists`]);
	const playlistsUrl = sourceOfId(channelId)?.channelPlaylistsUrl?.(channelId);
	// A source without channel playlists lists none.
	const listing = playlistsUrl ? await deps.ytdlp.listEntries(playlistsUrl) : null;
	const playlists = listing?.ok ? listing.value.entries.map((entry) => [entry.id, entry.title ?? ""] as const) : [];
	if (!playlists.length) {
		console.log(`${channelId}: no playlists found.`);
		return null;
	}
	const playlistDeps = {
		database: deps.database,
		ytdlp: deps.ytdlp,
		indexChannel: deps.indexChannel,
		art: deps.playlistArt ?? keepPlaylistArt,
	};
	const config = await settingsOf(deps.database);
	const total = playlists.length;
	for (const [idx, [playlistId, title]] of playlists.entries()) {
		await task.progress([`${name}: Looking for the channel's playlists`, `Progress: ${idx + 1}/${total}`], {
			progress: (idx + 1) / total,
		});
		try {
			await refreshPlaylist(playlistDeps, playlistId, { skipOnEmpty: true });
		} catch (error) {
			const message = [
				`${channelId}: skip failed playlist import`,
				error instanceof Error ? error.message : String(error),
			];
			console.log(message);
			await task.progress(message);
		}
		console.log(`add playlist: ${title}`);
		await randSleep(deps, config);
	}
	return null;
}

export function subscriptionJobs(deps: SubscriptionJobsDeps): JobDefinition[] {
	const playlistArt = deps.playlistArt ?? keepPlaylistArt;
	const refreshChannel: NonNullable<ScanDeps["refreshPodcasts"]> =
		deps.refreshPodcasts ?? ((channelId, config, task) => refreshChannelPodcasts(deps, channelId, config, task));
	const scanDeps = { ...deps, refreshPodcasts: refreshChannel };
	return [
		defineJob("update_subscribed", updateSubscribedData, async (data, task) => {
			const autoStart = subscriptionsOf(await settingsOf(deps.database)).auto_start;
			const added =
				data.automatic === "channels"
					? await findDue(scanDeps, task)
					: await scanSubscriptions(scanDeps, data.automatic, task);
			if (added && autoStart) await deps.enqueue("download_pending", { auto_only: true });
			return added ? `Found ${countOf(added, "video", "videos")} to add to the queue.` : null;
		}),
		defineJob(
			"subscribe_to",
			subscribeToData,
			(data, task) => subscriptionHandler({ ...deps, playlistArt }, data, task).subscribe(),
			{ positional: ["url_str", "expected_type", "preset", "keep_latest", "account_id"] },
		),
		defineJob(
			"index_playlists",
			indexPlaylistsData,
			(data, task) => indexChannelPlaylists(deps, data.channel_id, task),
			{
				positional: ["channel_id"],
			},
		),
		defineJob("refresh_podcasts", refreshPodcastsData, (_data, task) => refreshPodcasts(deps, task, refreshChannel)),
	];
}
