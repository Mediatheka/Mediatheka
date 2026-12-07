import { sql } from "drizzle-orm";
import { z } from "zod";
import type { Database } from "../../shared/db/client.ts";
import type { JobContext } from "../../shared/jobs/index.ts";
import { durationString } from "../../shared/lib/format.ts";
import type { ParsedUrl } from "../../shared/lib/url-parser.ts";
import { getMessage } from "../../shared/runtime/messages.ts";
import { runtimeQueue } from "../../shared/runtime/queue.ts";
import type { YtDlp } from "../../shared/ytdlp/index.ts";
import type { ChannelData } from "../channels/index-channel.ts";
import { lastChannelVideos, type SubscriptionSizes } from "../channels/remote.ts";
import { ignoreMembersVideo } from "./members.ts";
import { IGNORE_MEMBERS_ONLY, IGNORE_ROLLING_WINDOW, KNOWN_VIDEO_TYPES } from "./schema.ts";
import {
	allDownloads,
	type DownloadData,
	PENDING_QUEUE,
	restoreMembersOnlyDownload,
	saveDownload,
	updateStatus,
} from "./service.ts";

// backend/download/src/queue.py PendingList as the extract_download task runs it: every URL becomes queue rows,
// skipping what is indexed, queued or ignored; flat (fast add) takes channel and playlist listings as they are.

export const MEMBERS_RECHECK_SECONDS = 7 * 24 * 60 * 60;

/** A playlist as YoutubePlaylist.update_playlist leaves it: name, owner and flat entries. */
export type PlaylistListing = {
	name: string;
	channel: string;
	channel_id: string;
	entries: Record<string, unknown>[];
};

export type PendingDeps = Readonly<{
	database: Database;
	ytdlp: Pick<YtDlp, "extractInfo" | "listEntries">;
	settings: () => Promise<{ sleepInterval: number | null; sizes: SubscriptionSizes }>;
	/** ThumbManager.download_video_thumb. */
	videoThumb: (videoId: string, url: string | null) => Promise<void>;
	/** YoutubeChannel.build_json(upload=False): the channel's domain dict, throws when it cannot be built. */
	channel: (channelId: string) => Promise<ChannelData>;
	/** YoutubePlaylist.update_playlist; null when the playlist could not be extracted. */
	playlist: (playlistId: string) => Promise<PlaylistListing | null>;
	/** helper.is_shorts: a HEAD request to the shorts URL. */
	isShorts: (videoId: string) => Promise<boolean>;
	/** EnvironmentSettings.TZ, for upload dates. */
	timeZone: string;
	sleep?: (ms: number) => Promise<void>;
	random?: () => number;
	/** Epoch seconds with fractions, as Python's time(). */
	now?: () => number;
}>;

export type PendingOptions = {
	autoStart?: boolean;
	flat?: boolean;
	force?: boolean;
	restoreWindowIgnores?: boolean;
};

type Entry = Record<string, unknown>;
const ids = z.array(z.object({ id: z.string() }));
type ToAdd = Record<string, string | number | boolean | null> & { youtube_id: string; title: string };

/** DRF's CharField: a non-blank string or a number. */
function isChar(value: unknown): boolean {
	return (typeof value === "string" && value.trim() !== "") || (typeof value === "number" && Number.isFinite(value));
}

/** Python's random.randrange(low, high) for rand_sleep, which raises when the range is empty. */
async function randSleep(deps: PendingDeps, interval: number | null): Promise<void> {
	if (!interval) return;
	const low = Math.trunc(interval * 0.5);
	const high = Math.trunc(interval * 1.5);
	if (high <= low) return;
	const random = deps.random ?? Math.random;
	const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
	await sleep((low + Math.floor(random() * (high - low))) * 1000);
}

/** Midnight of a calendar date in a time zone, as epoch seconds (datetime.replace(tzinfo=ZoneInfo(TZ))). */
export function zonedMidnight(year: number, month: number, day: number, timeZone: string): number {
	const utc = Date.UTC(year, month - 1, day);
	const offsetAt = (instant: number) => {
		const parts = Object.fromEntries(
			new Intl.DateTimeFormat("en-US", {
				timeZone,
				hourCycle: "h23",
				year: "numeric",
				month: "2-digit",
				day: "2-digit",
				hour: "2-digit",
				minute: "2-digit",
				second: "2-digit",
			})
				.formatToParts(new Date(instant))
				.map((part) => [part.type, part.value]),
		);
		const local = Date.UTC(
			Number(parts.year),
			Number(parts.month) - 1,
			Number(parts.day),
			Number(parts.hour),
			Number(parts.minute),
			Number(parts.second),
		);
		return local - instant;
	};
	const first = utc - offsetAt(utc);
	return Math.floor((utc - offsetAt(first)) / 1000);
}

/** _extract_published: the timestamp, else the upload date at midnight in TZ, else null. */
export function extractPublished(data: Entry, timeZone: string): number | null {
	const timestamp = data.timestamp;
	if (typeof timestamp === "number" && timestamp) return Math.trunc(timestamp);
	if (typeof timestamp === "string" && timestamp) {
		const parsed = Number(timestamp.trim());
		if (timestamp.trim() !== "" && Number.isFinite(parsed)) return Math.trunc(parsed);
	}
	const uploadDate = data.upload_date;
	if (typeof uploadDate === "string" && uploadDate) {
		const match = /^(\d{4})(\d{1,2})(\d{1,2})$/.exec(uploadDate);
		const date = match && new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3])));
		if (!match || !date || date.getUTCDate() !== Number(match[3]) || date.getUTCMonth() !== Number(match[2]) - 1) {
			console.log(`${String(data.id)}: published date extraction failed.`);
			return null;
		}
		return zonedMidnight(Number(match[1]), Number(match[2]), Number(match[3]), timeZone);
	}
	return null;
}

function extractThumb(data: Entry): string | null {
	if ("thumbnail" in data) return data.thumbnail as string | null;
	const thumbnails = data.thumbnails;
	if (Array.isArray(thumbnails) && thumbnails.length > 0) {
		const last = thumbnails.at(-1) as Entry;
		return last.url as string;
	}
	return null;
}

export function createPendingList(deps: PendingDeps, options: PendingOptions = {}, task?: JobContext) {
	const autoStart = options.autoStart ?? false;
	const flat = options.flat ?? false;
	const force = options.force ?? false;
	const restoreWindowIgnores = options.restoreWindowIgnores ?? false;
	const now = deps.now ?? (() => Date.now() / 1000);

	let targetStatus = "pending";
	let allPending: DownloadData[] = [];
	let allIgnored: DownloadData[] = [];
	let membersRechecks = new Map<string, string>();
	let toSkip = new Set<string>();
	let allChannels = new Set<string>();
	let missing: ToAdd[] = [];
	let sleepInterval: number | null = null;
	let sizes: SubscriptionSizes = { channel_size: 50, live_channel_size: 50, shorts_channel_size: 50 };

	async function progress(lines: string[], extra: Parameters<JobContext["progress"]>[1] = {}) {
		if (task) await task.progress(lines, extra);
	}

	async function stopped(): Promise<boolean> {
		return task ? task.checkpoint() : false;
	}

	/** get_download, get_indexed and get_channels. */
	async function load(): Promise<void> {
		const rows = await allDownloads(deps.database);
		allPending = [];
		allIgnored = [];
		membersRechecks = new Map();
		toSkip = new Set();
		const importedAt = await getMessage(deps.database, "cookie:imported_at");
		const importedTimestamp = typeof importedAt.timestamp === "number" ? importedAt.timestamp : 0;
		const recheckBefore = Math.max(now() - MEMBERS_RECHECK_SECONDS, importedTimestamp);
		for (const row of rows) {
			if (row.status === "pending") allPending.push(row);
			else if (row.status === "ignore") {
				allIgnored.push(row);
				const reason = row.ignore_reason;
				const checkedAt = typeof row.members_checked_at === "number" ? row.members_checked_at : null;
				const canRestoreWindow = restoreWindowIgnores && reason === IGNORE_ROLLING_WINDOW;
				if (reason === IGNORE_MEMBERS_ONLY || (canRestoreWindow && checkedAt !== null)) {
					// A flat entry cannot confirm that access has changed.
					membersRechecks.set(row.youtube_id, String(reason));
					if (checkedAt === null || checkedAt < recheckBefore) continue;
				} else if (canRestoreWindow) continue;
			}
			toSkip.add(row.youtube_id);
		}
		for (const video of ids.parse(await deps.database.rows(sql`SELECT id FROM video`))) toSkip.add(video.id);
		allChannels = new Set(ids.parse(await deps.database.rows(sql`SELECT id FROM channel`)).map((row) => row.id));
	}

	function extractVidType(data: Entry): Promise<string> | string {
		const declared = data.vid_type;
		if (declared && (KNOWN_VIDEO_TYPES as readonly string[]).includes(String(declared))) return String(declared);
		if (data.live_status === "was_live") return "streams";
		if (Number(data.width ?? 0) > Number(data.height ?? 0)) return "videos";
		const duration = data.duration;
		if (typeof duration === "number" && Number.isInteger(duration) && duration > 3 * 60) return "videos";
		return deps.isShorts(String(data.id)).then((shorts) => (shorts ? "shorts" : "videos"));
	}

	/** _parse_entry: the queue row of one extracted video, or null for redirects, live and invalid entries. */
	async function parseEntry(youtubeId: string, data: Entry): Promise<ToAdd | null> {
		if (data.id !== youtubeId) {
			console.log(`${youtubeId}: skipping redirect, id not matching`);
			return null;
		}
		if (data.live_status === "is_upcoming" || data.live_status === "is_live") {
			console.log(`${youtubeId}: skip is_upcoming or is_live`);
			return null;
		}
		const channelId = data.channel_id;
		const toAdd = {
			channel_id: channelId as string,
			channel_indexed: allChannels.has(String(channelId)),
			channel_name: data.channel as string,
			duration: durationString(Number(data.duration ?? 0) || 0),
			published: extractPublished(data, deps.timeZone),
			timestamp: Math.trunc(Date.now() / 1000),
			title: data.title as string,
			vid_thumb_url: extractThumb(data),
			vid_type: await extractVidType(data),
			youtube_id: String(data.id),
		};
		const valid =
			isChar(toAdd.channel_id) &&
			isChar(toAdd.channel_name) &&
			isChar(toAdd.title) &&
			(toAdd.vid_thumb_url === null || isChar(toAdd.vid_thumb_url));
		if (!valid) {
			console.log(`${youtubeId}: serializer failed`);
			await progress(["Adding extracted videos failed.", "Status code: 403", `Failed Videos: ${youtubeId}`], {
				level: "error",
			});
			return null;
		}
		return toAdd as ToAdd;
	}

	/** _parse_video: a full extraction of one video, with its thumbnail. */
	async function parseVideo(videoId: string, vidType: string | null, entry?: Entry): Promise<ToAdd | null> {
		const checkedAt = now();
		const info = await deps.ytdlp.extractInfo(`https://www.youtube.com/watch?v=${videoId}`);
		if (!(!info.ok && info.failure.reason === "invalid_cookie")) await randSleep(deps, sleepInterval);
		if (!info.ok) {
			const reason = info.failure.reason === "invalid_cookie" ? "auth" : info.failure.reason;
			if (reason === "members") {
				await ignoreMembersVideo(deps.database, {
					videoId,
					vidType,
					entry: entry ?? {},
					checkedAt,
					userIgnore: targetStatus === "ignore",
					allChannels,
					restoreWindowIgnores,
				});
				toSkip.add(videoId);
			}
			console.log(`${videoId}: video metadata extraction failed, skipping`);
			await progress(["Video extraction failed.", `Reason: ${reason}`], { level: "error" });
			return null;
		}
		const meta: Entry = { ...info.value };
		if (!["id", "title", "channel", "channel_id"].every((key) => key in meta)) {
			console.log(`${videoId}: video metadata extraction incomplete, skipping`);
			await progress(["Video extraction failed.", "Metadata extraction incomplete."], { level: "error" });
			return null;
		}
		meta.vid_type = vidType;
		const toAdd = await parseEntry(videoId, meta);
		if (!toAdd) return null;
		await deps.videoThumb(videoId, toAdd.vid_thumb_url as string | null);
		if (membersRechecks.has(videoId)) toSkip.add(videoId);
		return toAdd;
	}

	async function notifyAdd(itemType: string, name: string, idx: number, total: number) {
		const title = itemType.charAt(0).toUpperCase() + itemType.slice(1);
		const lines = flat
			? [`Bulk extracting ${title}: '${name}'.`, `Fast adding item ${idx}/${total}.`]
			: [`Full extracting ${title}: '${name}'`, `Parsing item ${idx}/${total}.`];
		await progress(lines, { progress: idx / total });
	}

	/** _add_video */
	async function addVideo(url: string, vidType: string): Promise<ToAdd | null> {
		if (autoStart && allPending.some((item) => item.youtube_id === url)) {
			await updateStatus(deps.database, url, "priority");
			return null;
		}
		const isMissing = missing.some((item) => item.youtube_id === url);
		if (!force && (isMissing || (toSkip.has(url) && membersRechecks.get(url) !== IGNORE_MEMBERS_ONLY))) {
			console.log(`${url}: skipped adding already indexed video to download.`);
			return null;
		}
		// Python's precedence: (force and ignored) or pending.
		if (
			(force && allIgnored.some((item) => item.youtube_id === url)) ||
			allPending.some((item) => item.youtube_id === url)
		) {
			console.log(`${url}: skipped adding force video already in queue.`);
			return null;
		}
		const toAdd = await parseVideo(url, vidType);
		if (toAdd) missing.push(toAdd);
		return toAdd;
	}

	/** _parse_channel */
	async function parseChannel(entry: ParsedUrl & { limit?: number | null }): Promise<void> {
		const videos = await lastChannelVideos(deps.ytdlp, entry.url, {
			limit: entry.limit ?? null,
			queryFilter: entry.vid_type,
			sizes,
		});
		if (videos.length === 0) {
			console.log(`${entry.url}: no videos to add from channel, skipping`);
			return;
		}
		const channel = await deps.channel(entry.url);
		const total = videos.length;
		for (const [index, video] of videos.entries()) {
			const toAdd = await parseChannelVideo(video, entry.vid_type, channel);
			if (await stopped()) break;
			if (!toAdd) continue;
			missing.push(toAdd);
			await notifyAdd("channel", channel.channel_name, index + 1, total);
		}
	}

	async function parseChannelVideo(video: Entry, vidType: string, channel: ChannelData): Promise<ToAdd | null> {
		const videoId = String(video.id);
		if (toSkip.has(videoId)) return null;
		if (flat && !membersRechecks.has(videoId)) {
			const data = { ...video };
			if (!data.channel) data.channel = channel.channel_name;
			if (!data.channel_id) data.channel_id = channel.channel_id;
			return parseEntry(videoId, data);
		}
		return parseVideo(videoId, vidType, { ...video, channel_id: channel.channel_id, channel: channel.channel_name });
	}

	/** _parse_playlist */
	async function parsePlaylist(url: string, limit: number | null | undefined): Promise<void> {
		const playlist = await deps.playlist(url);
		if (!playlist) {
			console.log(`${url}: playlist metadata extraction failed, skipping`);
			return;
		}
		const results = limit ? playlist.entries.slice(0, limit) : playlist.entries;
		const total = results.length;
		for (const [index, video] of results.entries()) {
			const videoId = String(video.id);
			if (toSkip.has(videoId)) continue;
			if (await stopped()) break;
			let toAdd: ToAdd | null;
			if (flat && !membersRechecks.has(videoId)) {
				const data = { ...video };
				if (!data.channel) data.channel = playlist.channel;
				if (!data.channel_id) data.channel_id = playlist.channel_id;
				toAdd = await parseEntry(videoId, data);
			} else {
				toAdd = await parseVideo(videoId, null, video);
			}
			if (!toAdd) continue;
			missing.push(toAdd);
			await notifyAdd("playlist", playlist.name, index + 1, total);
		}
	}

	/** add_to_pending */
	async function addToPending(status: string): Promise<number> {
		if (missing.length === 0) {
			await progress(["Extracting videos completed.", "No new videos found to add."]);
			return 0;
		}
		await progress(["Adding new videos to download queue.", `Bulk adding ${missing.length} videos`]);
		let added = 0;
		for (const entry of missing) {
			const row = { ...entry, status, auto_start: autoStart };
			const videoId = entry.youtube_id;
			const saved = await deps.database.transaction(async (tx) => {
				if (membersRechecks.get(videoId) === IGNORE_MEMBERS_ONLY) {
					if (!(await restoreMembersOnlyDownload(tx, row))) return false;
				} else if ((await saveDownload(tx, row, { restoreWindowIgnore: restoreWindowIgnores })) !== status) {
					return false;
				}
				await runtimeQueue(tx, PENDING_QUEUE).add(videoId, tx);
				return true;
			});
			if (!saved) continue;
			membersRechecks.delete(videoId);
			added += 1;
		}
		await progress(["Adding new videos to the queue completed.", `Added ${added} videos.`]);
		return added;
	}

	return {
		/** parse_url_list: returns how many rows were added. */
		async parseUrlList(entries: readonly (ParsedUrl & { limit?: number | null })[], status = "pending") {
			targetStatus = status;
			const settings = await deps.settings();
			sleepInterval = settings.sleepInterval;
			sizes = settings.sizes;
			await load();
			let added = 0;
			const total = entries.length;
			for (const [index, entry] of entries.entries()) {
				const idx = index + 1;
				await progress([`Extracting URL ${idx}/${total}`], { progress: idx / total });
				if (entry.type === "video") {
					const toAdd = await addVideo(entry.url, entry.vid_type);
					if (toAdd) await notifyAdd("video", toAdd.title, idx, total);
				} else if (entry.type === "channel") {
					await parseChannel(entry);
				} else if (entry.type === "playlist") {
					await parsePlaylist(entry.url, entry.limit);
				} else {
					throw new Error(`invalid url_type: ${JSON.stringify(entry)}`);
				}
				if (missing.length > 0) {
					added += await addToPending(status);
					missing = [];
				}
				if (await stopped()) break;
				if (entry.type !== "video") await randSleep(deps, sleepInterval);
			}
			return added;
		},
	};
}
