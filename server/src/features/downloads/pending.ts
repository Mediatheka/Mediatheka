import { sql } from "drizzle-orm";
import { z } from "zod";
import type { Database } from "../../shared/db/client.ts";
import type { JobContext } from "../../shared/jobs/index.ts";
import { durationString } from "../../shared/lib/format.ts";
import { countOf } from "../../shared/lib/plural.ts";
import { unstorableText } from "../../shared/lib/storable-text.ts";
import type { ParsedUrl } from "../../shared/lib/url-parser.ts";
import { getMessage } from "../../shared/runtime/messages.ts";
import { runtimeQueue } from "../../shared/runtime/queue.ts";
import {
	type Catalog,
	CatalogError,
	type CatalogVideo,
	catalogOf,
	type ListingCheck,
	type ListingCursor,
	storedIdFrom,
	videoUrl,
} from "../../shared/sources/index.ts";
import { copyOwner, filmsId, nativeVideo, playlistId } from "../../shared/sources/youtube/library.ts";
import { diagnosticReason, type YtDlp, YtDlpAbortError } from "../../shared/ytdlp/index.ts";
import type { ChannelData } from "../channels/index-channel.ts";
import { ChannelListingError, lastChannelVideos, type SubscriptionSizes } from "../channels/remote.ts";
import type { WindowType } from "../subscriptions/presets.ts";
import { currentWindow, validEntry, youtubeChannel } from "../subscriptions/window-policy.ts";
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
import {
	checkTitle,
	episodeDetails,
	type LibraryAdd,
	latestEpisodes,
	numberEpisodes,
	prepareLibrary,
	saveEpisodeDetails,
} from "./youtube-library.ts";

// django:download/src/queue.py PendingList as the extract_download task runs it: every URL becomes queue rows,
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
	/** The catalog of an ID's source (shared/sources catalogOf unless given); null where yt-dlp lists and extracts. */
	catalog?: (id: string) => Catalog | null;
	/**
	 * Stores a channel a catalog filed queued videos under, with its art, unless it is stored (indexDescribedChannel).
	 * Only sources with a catalog need it.
	 */
	describedChannel?: (data: ChannelData) => Promise<void>;
	sleep?: (ms: number) => Promise<void>;
	random?: () => number;
	/** Epoch seconds with fractions, as Python's time(). */
	now?: () => number;
}>;

export type PendingOptions = {
	autoStart?: boolean;
	library?: LibraryAdd;
	flat?: boolean;
	force?: boolean;
	restoreWindowIgnores?: boolean;
	/**
	 * observe_channel, for the channel checks of channel scheduling: listings are strict, failures of one channel are recorded as
	 * its check result instead of failing the run, and the listed entries carry the publication times of full
	 * extractions.
	 */
	observeChannel?: boolean;
};

/** One recorded failure of an observed channel check: the stage and a fixed category, never yt-dlp's text. */
export type ChannelFailure = { stage: "listing" | "channel_details" | "video_details"; reason: string };

/** What an observed channel check saw (channel_entries, channel_failure, channel_discovered). */
export type ChannelObservation = {
	added: number;
	/** The listed entries per video type, in listing order. */
	entries: Map<string, Record<string, unknown>[]>;
	failure: ChannelFailure | null;
	/** Absent if any failure affects the whole channel, even when another failure wins the diagnostic. */
	failedTabs?: ReadonlySet<string>;
	/** Listed IDs not already archived, queued, ignored or remembered by the series. */
	discovered: Set<string>;
	/** A catalog's bounded check: where its next one goes on (ListingCheck.cursor). */
	cursor?: ListingCursor | null;
};

/** ChannelVideoConnectionError: a lost connection during an observed check ends its other videos and tabs. */
class ChannelVideoConnectionError extends Error {}

type Entry = Record<string, unknown>;
/**
 * One URL to queue: limit keeps the newest that many of a channel; variants narrows a catalog's channel to those
 * variants; check makes it a subscription's bounded check for new videos (ListingCheck), paced here.
 */
export type QueueEntry = ParsedUrl & {
	limit?: number | null;
	check?: Omit<ListingCheck, "pause"> | null;
};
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
	let fresh: Awaited<ReturnType<typeof prepareLibrary>>["fresh"] = null;
	let initial: Entry[] | undefined;
	let firstInfo: Awaited<ReturnType<PendingDeps["ytdlp"]["extractInfo"]>> | undefined;
	let numbering: Awaited<ReturnType<typeof numberEpisodes>> | undefined;
	const autoStart = options.autoStart ?? false;
	const flat = options.flat ?? false;
	const force = !options.library && (options.force ?? false);
	const restoreWindowIgnores = options.restoreWindowIgnores ?? false;
	const observeChannel = options.observeChannel ?? false;
	const now = deps.now ?? (() => Date.now() / 1000);

	let targetStatus = "pending";
	let allPending: DownloadData[] = [];
	let allIgnored: DownloadData[] = [];
	let membersRechecks = new Map<string, string>();
	let toSkip = new Set<string>();
	let allChannels = new Set<string>();
	let missing: ToAdd[] = [];
	// A playlist or direct URL can add the same ID independently of a channel read.
	const positions = new WeakMap<ToAdd, { channelId: string; type: WindowType; position: number }>();
	const warned = new Set<string>();
	let sleepInterval: number | null = null;
	let sizes: SubscriptionSizes = { channel_size: 50, live_channel_size: 50, shorts_channel_size: 50 };
	let channelKnown = new Set<string>();
	const channelEntries = new Map<string, Record<string, unknown>[]>();
	const channelDiscovered = new Set<string>();
	let channelFailure: ChannelFailure | null = null;
	let failedTabs: Set<string> | undefined = new Set();
	let currentTab: QueueEntry["vid_type"] | undefined;
	/** Where a catalog's bounded check goes on next time; undefined while none ran. */
	let checkCursor: ListingCursor | null | undefined;
	const catalogFor = deps.catalog ?? catalogOf;
	/** Channels a catalog filed this URL's videos under, stored with them. */
	const described = new Map<string, ChannelData>();
	/** Thumbnails of this URL's catalog videos, fetched once all of its videos are read and their channels stored. */
	const catalogThumbs: [videoId: string, url: string | null][] = [];

	/** _record_channel_failure: one failure per check, a rate limit replacing an earlier one. */
	function recordChannelFailure(stage: ChannelFailure["stage"], reason: string): void {
		if (!currentTab || currentTab === "unknown" || stage === "channel_details") failedTabs = undefined;
		else failedTabs?.add(currentTab);
		if (channelFailure === null || reason === "rate_limit") channelFailure = { stage, reason };
	}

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
		const videos = ids.parse(await deps.database.rows(sql`SELECT id FROM video`));
		for (const video of videos) toSkip.add(video.id);
		if (observeChannel) {
			channelKnown = new Set([
				...videos.map((video) => video.id),
				...[...allPending, ...allIgnored].map((row) => row.youtube_id),
			]);
		}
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

	/**
	 * A video a catalog described, as a queue row with the source's details; its channel is stored with it. A
	 * catalog's answer is complete or fails, so a row the queue cannot take fails the URL instead of being skipped.
	 */
	async function catalogEntry(video: CatalogVideo): Promise<ToAdd> {
		storable(video.id, video);
		if (!described.has(video.channel.channel_id)) described.set(video.channel.channel_id, video.channel);
		allChannels.add(video.channel.channel_id);
		const toAdd = await parseEntry(video.id, { ...video.info });
		if (!toAdd) throw new CatalogError(`${video.id}: its source described it incompletely`, "incomplete");
		return { ...toAdd, ...video.metadata } as ToAdd;
	}

	/**
	 * A catalog's video as its own page describes it, checked against what a listing said about it (listed). A flat
	 * add reads the page too, since a listing alone cannot say whose episode it is or which variant; it only leaves
	 * the thumbnail out.
	 */
	async function catalogVideo(catalog: Catalog, videoId: string, listed?: CatalogVideo): Promise<ToAdd | null> {
		const video = await catalog.video(videoId, listed);
		// An alias can name an episode already stored under its canonical ID.
		if (video.id !== videoId && (await known(video.id))) return null;
		const toAdd = await catalogEntry(video);
		if (!flat) catalogThumbs.push([toAdd.youtube_id, toAdd.vid_thumb_url as string | null]);
		return toAdd;
	}

	function storable(id: string, described: unknown): void {
		const where = unstorableText(described);
		if (where) throw new CatalogError(`${id}: its source sent text the archive cannot store (${where})`, "incomplete");
	}

	/**
	 * A listing must agree with the archive about the episodes it holds already, as it must with their pages: an
	 * episode stored under another channel or as another variant fails the listing, whichever came first.
	 */
	async function checkStored(videos: readonly CatalogVideo[]): Promise<void> {
		const known = videos.filter((video) => toSkip.has(video.id));
		if (known.length === 0) return;
		const ids = sql.join(
			known.map((video) => sql`${video.id}`),
			sql`, `,
		);
		const rows = await deps.database.rows(sql`
			SELECT id, channel_id, metadata ->> 'variant' AS variant FROM download WHERE id IN (${ids})
			UNION ALL SELECT id, channel_id, variant FROM video WHERE id IN (${ids})
		`);
		for (const row of rows) {
			const listed = known.find((video) => video.id === row.id) as CatalogVideo;
			if (row.channel_id !== listed.channel.channel_id) {
				throw new CatalogError(
					`${listed.id} is stored under ${String(row.channel_id)}, its listing names ${listed.channel.channel_id}`,
					"incomplete",
				);
			}
			if (row.variant !== null && row.variant !== listed.metadata.variant) {
				throw new CatalogError(
					`${listed.id} is stored as ${String(row.variant)}, its listing names ${String(listed.metadata.variant)}`,
					"incomplete",
				);
			}
		}
	}

	/** A channel link of a source with a catalog: its listing, each video in full unless flat. */
	async function parseCatalogChannel(catalog: Catalog, entry: QueueEntry): Promise<void> {
		const before = { missing: missing.length, thumbs: catalogThumbs.length };
		try {
			await readCatalogChannel(catalog, entry);
		} catch (error) {
			if (!observeChannel || !(error instanceof CatalogError)) throw error;
			// An observed check records the failure and keeps nothing of the channel it could not read in full.
			recordChannelFailure(missing.length > before.missing ? "video_details" : "listing", error.reason);
			missing.length = before.missing;
			catalogThumbs.length = before.thumbs;
			described.clear();
		}
	}

	async function readCatalogChannel(catalog: Catalog, entry: QueueEntry): Promise<void> {
		const listing = await catalog.listing(entry.url, {
			limit: entry.limit ?? null,
			season: entry.season ?? null,
			variants: entry.variants ?? null,
			known: entry.check ? toSkip : null,
			// Listing pages are paced as the episode pages after them are.
			check: entry.check ? { ...entry.check, pause: () => randSleep(deps, sleepInterval) } : null,
		});
		if (entry.check) checkCursor = listing.cursor ?? null;
		if (listing.channel) {
			storable(listing.channel.channel_id, listing.channel);
			described.set(listing.channel.channel_id, listing.channel);
		}
		if (observeChannel) {
			channelEntries.set(
				entry.vid_type,
				listing.videos.map((video) => ({ ...video.info })),
			);
			for (const video of listing.videos) if (!channelKnown.has(video.id)) channelDiscovered.add(video.id);
		}
		await checkStored(listing.videos);
		const name = listing.channel?.channel_name ?? entry.url;
		const total = listing.videos.length;
		let read = 0;
		for (const [index, listed] of listing.videos.entries()) {
			if (toSkip.has(listed.id) || missing.some((item) => item.youtube_id === listed.id)) continue;
			if (await stopped()) break;
			if (entry.check && read >= entry.check.episodes) break;
			// One page per new episode, paced as yt-dlp's extractions are.
			if (read > 0) await randSleep(deps, sleepInterval);
			read += 1;
			const toAdd = await catalogVideo(catalog, listed.id, listed);
			if (!toAdd) continue;
			missing.push(toAdd);
			await notifyAdd("channel", name, index + 1, total);
		}
	}

	/** Stores the channels a catalog named for this URL, then its videos' thumbnails, before the videos are queued. */
	async function storeDescribed(): Promise<void> {
		if (described.size > 0) {
			if (!deps.describedChannel) throw new Error("this pending list cannot store the channels a catalog names");
			for (const data of described.values()) await deps.describedChannel(data);
			described.clear();
		}
		for (const [videoId, url] of catalogThumbs.splice(0)) await deps.videoThumb(videoId, url);
	}

	/** _parse_video: a full extraction of one video, with its thumbnail. */
	async function parseVideo(videoId: string, vidType: string | null, entry?: Entry): Promise<ToAdd | null> {
		const catalog = catalogFor(videoId);
		if (catalog) return catalogVideo(catalog, videoId);
		const checkedAt = now();
		let info: Awaited<ReturnType<PendingDeps["ytdlp"]["extractInfo"]>>;
		try {
			info = firstInfo && initial?.[0]?.id === videoId ? firstInfo : await deps.ytdlp.extractInfo(videoUrl(videoId));
		} catch (error) {
			if (!observeChannel || !(error instanceof YtDlpAbortError)) throw error;
			recordChannelFailure("video_details", diagnosticReason(error.message));
			throw new ChannelVideoConnectionError();
		}
		if (!(!info.ok && info.failure.reason === "invalid_cookie")) await randSleep(deps, sleepInterval);
		if (!info.ok) {
			const reason = info.failure.reason === "invalid_cookie" ? "auth" : info.failure.reason;
			if (reason === "members" && !fresh) {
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
			} else if (observeChannel && reason !== "private") {
				recordChannelFailure("video_details", reason);
			}
			console.log(`${videoId}: video metadata extraction failed, skipping`);
			await progress(["Video extraction failed.", `Reason: ${reason}`], { level: "error" });
			return null;
		}
		const meta: Entry = { ...info.value };
		if (!["id", "title", "channel", "channel_id"].every((key) => key in meta)) {
			recordChannelFailure("video_details", "incomplete");
			console.log(`${videoId}: video metadata extraction incomplete, skipping`);
			await progress(["Video extraction failed.", "Metadata extraction incomplete."], { level: "error" });
			return null;
		}
		// yt-dlp names native IDs; the queue compares and stores the source's stored ones.
		for (const key of ["id", "channel_id"]) {
			const native = meta[key];
			if (typeof native === "string") meta[key] = storedIdFrom(videoId, native);
		}
		// _observe_video: the listed entry takes the publication times of the full extraction.
		if (observeChannel && entry) {
			for (const key of ["timestamp", "release_timestamp", "upload_date", "live_status"]) {
				if (key in meta) entry[key] = meta[key];
			}
		}
		const owner = copyOwner(videoId);
		if (owner) {
			if (meta.id !== nativeVideo(videoId)) throw new Error("Unexpected YouTube redirect");
			const name = entry?.channel_id === owner ? entry.channel : (await deps.channel(owner)).channel_name;
			meta.id = videoId;
			meta.channel_id = owner;
			meta.channel = name;
			if (options.library?.kind === "film" && options.library.title) meta.title = options.library.title;
			if (owner === filmsId) checkTitle(meta.title);
		}
		meta.vid_type = owner ? "videos" : vidType;
		const toAdd = await parseEntry(videoId, meta);
		if (!toAdd) return null;
		if (owner === filmsId && options.library?.kind === "film" && options.library.year)
			toAdd.film_year = options.library.year;
		if (owner && playlistId(owner)) {
			const order = numbering ?? (await numberEpisodes(deps.database, owner, []));
			const number = order.numbers.get(videoId);
			if (!number) throw new Error("Episode not in series");
			toAdd.season = order.season;
			toAdd.episode = number;
		}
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

	/** Whether a video is indexed, queued or ignored already, so adding it changes nothing (or only its priority). */
	async function known(url: string): Promise<boolean> {
		if (autoStart && allPending.some((item) => item.youtube_id === url)) {
			await updateStatus(deps.database, url, "priority");
			return true;
		}
		const isMissing = missing.some((item) => item.youtube_id === url);
		if (!force && (isMissing || (toSkip.has(url) && membersRechecks.get(url) !== IGNORE_MEMBERS_ONLY))) {
			console.log(`${url}: skipped adding already indexed video to download.`);
			return true;
		}
		// Python's precedence: (force and ignored) or pending.
		if (
			(force && allIgnored.some((item) => item.youtube_id === url)) ||
			allPending.some((item) => item.youtube_id === url)
		) {
			console.log(`${url}: skipped adding force video already in queue.`);
			return true;
		}
		return false;
	}

	/** _add_video */
	async function addVideo(url: string, vidType: string): Promise<ToAdd | null> {
		if (await known(url)) return null;
		const toAdd = await parseVideo(url, vidType);
		if (toAdd) missing.push(toAdd);
		return toAdd;
	}

	/** _parse_channel */
	async function parseChannel(entry: QueueEntry): Promise<void> {
		const videos = await channelResults(entry);
		if (!videos?.length) {
			console.log(`${entry.url}: no videos to add from channel, skipping`);
			return;
		}
		let channel: ChannelData;
		try {
			channel = fresh?.channel ?? (await deps.channel(entry.url));
		} catch (error) {
			if (!observeChannel) throw error;
			recordChannelFailure("channel_details", diagnosticReason(error instanceof Error ? error.message : error));
			return;
		}
		numbering = playlistId(entry.url)
			? (fresh?.numbering ??
				(await numberEpisodes(
					deps.database,
					entry.url,
					videos.map((v) => String(v.id)),
				)))
			: undefined;
		const limit = numbering?.limit;
		const extracted = new Map<string, z.infer<typeof episodeDetails>>();
		const candidates: ToAdd[] = limit ? [] : missing;
		const total = videos.length;
		const windowed = targetStatus === "pending" && youtubeChannel(entry.url);
		const counts = { videos: 0, shorts: 0 };
		const pastWindow = new Set<WindowType>();
		const invalid = new Set(videos.filter((video) => !validEntry(video)).map((video) => video.vid_type));
		try {
			for (const [index, video] of videos.entries()) {
				const id = String(video.id);
				const tab = video.vid_type;
				const type = windowed && (tab === "videos" || tab === "shorts") && !invalid.has(tab) ? tab : null;
				const position = type ? ++counts[type] : 0;
				const cached = numbering?.details.get(id);
				if (cached) {
					channelDiscovered.delete(id);
					if (cached.published !== null) video.timestamp = cached.published;
				}
				if (toSkip.has(id)) continue;
				if (cached?.title && numbering) {
					const episode = numbering.numbers.get(id);
					if (!episode) throw new Error("Episode not in series");
					candidates.push({
						...cached,
						title: cached.title,
						youtube_id: id,
						channel_id: entry.url,
						channel_name: channel.channel_name,
						channel_indexed: true,
						vid_type: "videos",
						timestamp: Math.trunc(Date.now() / 1000),
						season: numbering.season,
						episode,
					});
					continue;
				}
				if (type) {
					// An all-tabs read can still have other tabs to extract.
					if (pastWindow.has(type)) continue;
					const size = await currentWindow(deps.database, entry.url, sizes, warned, type);
					if (size !== null && position > size) {
						if (entry.vid_type === type) break;
						pastWindow.add(type);
						continue;
					}
				}
				const toAdd = await parseChannelVideo(video, type ?? entry.vid_type, channel);
				if (await stopped()) break;
				if (!toAdd) continue;
				if (type) positions.set(toAdd, { channelId: entry.url, type, position });
				if (numbering) {
					const details = episodeDetails.parse(toAdd);
					if (fresh) numbering.details.set(id, details);
					else extracted.set(id, details);
				}
				candidates.push(toAdd);
				await notifyAdd("channel", channel.channel_name, index + 1, total);
			}
		} finally {
			if (extracted.size) await saveEpisodeDetails(deps.database, entry.url, extracted);
		}
		if (limit && candidates.length) {
			const keep = await latestEpisodes(deps.database, entry.url, limit, candidates);
			for (const candidate of candidates) if (keep.has(candidate.youtube_id)) missing.push(candidate);
		}
	}

	/** _channel_results: an observed check lists strictly and records what it listed. */
	async function channelResults(entry: QueueEntry): Promise<Entry[] | null> {
		let videos: Entry[];
		try {
			videos =
				initial ??
				(await lastChannelVideos(deps.ytdlp, entry.url, {
					limit: entry.limit ?? null,
					queryFilter: entry.vid_type,
					sizes,
					strict: observeChannel,
				}));
		} catch (error) {
			if (!observeChannel) throw error;
			if (error instanceof ChannelListingError) recordChannelFailure("listing", error.reason);
			else if (error instanceof YtDlpAbortError) recordChannelFailure("listing", diagnosticReason(error.message));
			else throw error;
			return null;
		}
		if (observeChannel) {
			channelEntries.set(entry.vid_type, videos);
			for (const video of videos) {
				const id = String(video.id);
				if (!channelKnown.has(id)) channelDiscovered.add(id);
			}
		}
		return videos;
	}

	async function parseChannelVideo(video: Entry, vidType: string, channel: ChannelData): Promise<ToAdd | null> {
		const videoId = String(video.id);
		if (flat && !copyOwner(videoId) && !membersRechecks.has(videoId)) {
			const data = { ...video };
			if (!data.channel) data.channel = channel.channel_name;
			if (!data.channel_id) data.channel_id = channel.channel_id;
			return parseEntry(videoId, data);
		}
		// As in Django the listed entry itself takes the channel, so an observed check reads what the extraction adds.
		Object.assign(video, { channel_id: channel.channel_id, channel: channel.channel_name });
		return parseVideo(videoId, vidType, video);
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
			if (flat && !copyOwner(videoId) && !membersRechecks.has(videoId)) {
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
		await progress(bulkAddLines(missing.length));
		if (missing.length === 0) return 0;
		let added = 0;
		// Saved rows are valid. Adding the link again completes it, while deleting data risks other imports.
		for (const entry of missing) {
			const row = { ...entry, status, auto_start: autoStart };
			const videoId = entry.youtube_id;
			const saved = await deps.database.transaction(async (tx) => {
				const listed = positions.get(entry);
				if (listed) {
					const size = await currentWindow(tx, listed.channelId, sizes, warned, listed.type, true);
					if (size !== null && listed.position > size) return false;
				}
				if (membersRechecks.get(videoId) === IGNORE_MEMBERS_ONLY) {
					if (!(await restoreMembersOnlyDownload(tx, row))) return false;
				} else if ((await saveDownload(tx, row, { restoreWindowIgnore: restoreWindowIgnores })) !== status) {
					return false;
				}
				if (fresh && !(await tx.rows(fresh.insert)).length)
					throw new Error("Series added concurrently. Retry the playlist.");
				if (fresh) await saveEpisodeDetails(tx, fresh.channel.channel_id, fresh.numbering.details);
				await runtimeQueue(tx, PENDING_QUEUE).add(videoId, tx);
				return true;
			});
			if (!saved) continue;
			fresh = null;
			membersRechecks.delete(videoId);
			added += 1;
		}
		await progress(addedLines(added));
		return added;
	}

	return {
		/** parse_url_list: returns how many rows were added. */
		async parseUrlList(entries: readonly QueueEntry[], status = "pending") {
			warned.clear();
			targetStatus = status;
			if (options.library) {
				if (entries.length !== 1 || !entries[0]) throw new Error("Expected one YouTube link");
				const prepared = await prepareLibrary(deps, entries[0], options.library);
				fresh = prepared.fresh;
				initial = prepared.entries;
				firstInfo = prepared.firstInfo;
				entries = [prepared.target];
			}
			const settings = await deps.settings();
			sleepInterval = settings.sleepInterval;
			sizes = settings.sizes;
			await load();
			if (fresh) allChannels.add(fresh.channel.channel_id);
			let added = 0;
			const total = entries.length;
			for (const [index, entry] of entries.entries()) {
				const idx = index + 1;
				await progress([`Extracting URL ${idx}/${total}`], { progress: idx / total });
				if (entry.type === "video") {
					const toAdd = await addVideo(entry.url, entry.vid_type);
					if (toAdd) await notifyAdd("video", toAdd.title, idx, total);
				} else if (entry.type === "channel") {
					const catalog = catalogFor(entry.url);
					currentTab = entry.vid_type;
					try {
						if (catalog) await parseCatalogChannel(catalog, entry);
						else await parseChannel(entry);
					} catch (error) {
						if (error instanceof ChannelVideoConnectionError) break;
						throw error;
					} finally {
						currentTab = undefined;
					}
				} else if (entry.type === "playlist") {
					await parsePlaylist(entry.url, entry.limit);
				} else {
					throw new Error(`invalid url_type: ${JSON.stringify(entry)}`);
				}
				await storeDescribed();
				if (missing.length > 0) {
					added += await addToPending(status);
					missing = [];
				}
				if (await stopped()) break;
				if (entry.type !== "video") await randSleep(deps, sleepInterval);
			}
			if (fresh) throw new Error("No episodes could be queued. The series was not added.");
			return added;
		},
		/** What an observed check saw, after parseUrlList. */
		observation(added: number): ChannelObservation {
			return {
				added,
				entries: channelEntries,
				failure: channelFailure,
				...(failedTabs && { failedTabs }),
				discovered: channelDiscovered,
				...(checkCursor === undefined ? {} : { cursor: checkCursor }),
			};
		},
	};
}

/** The task lines before adding found videos to the queue; none found says so instead. */
export function bulkAddLines(count: number): string[] {
	return count === 0
		? ["Extracting videos completed.", "No new videos found to add."]
		: ["Adding new videos to download queue.", `Bulk adding ${countOf(count, "video", "videos")}`];
}

/** The task lines once the found videos are in the queue. */
export function addedLines(added: number): string[] {
	return ["Adding new videos to the queue completed.", `Added ${countOf(added, "video", "videos")}.`];
}
