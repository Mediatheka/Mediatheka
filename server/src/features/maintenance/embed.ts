import { link, lstat, mkdir, mkdtemp, realpath, rm, stat, writeFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { sql } from "drizzle-orm";
import type { Database, Executor } from "../../shared/db/client.ts";
import type { Json } from "../../shared/lib/drf-fields.ts";
import { durationString } from "../../shared/lib/format.ts";
import {
	type ArchiveArtKey,
	type ReadTags,
	readArchiveTags,
	type TagPython,
} from "../../shared/media-tools/archive-tags.ts";
import { type ImageTools, imageInfo, rgbJpeg } from "../../shared/media-tools/image.ts";
import { type Probe, probeMedia } from "../../shared/media-tools/probe.ts";
import { isChannelId, isVideoId } from "../../shared/sources/index.ts";
import type { Storage } from "../../shared/storage/index.ts";
import { allocate, readable } from "../../shared/storage/library.ts";
import { type ChannelData, saveChannel, storedChannel } from "../channels/index-channel.ts";
import { createSubtitles, type SubtitleSettings, type Track } from "../downloads/subtitles.ts";
import { indexVideo, SOURCE_DETAILS, type VideoDocument } from "../videos/index.ts";
import { EmbedError } from "./embed-error.ts";
import { channelFromEmbed, videoFromEmbed } from "./serializers.ts";

export { EmbedError };

// django:video/src/meta_embed.py IndexFromEmbed: restores the index and the cache artwork from the archive block
// an MP4 carries, without ever writing to the file. The tags are read by the mutagen helper of download processing
// (shared/media-tools/archive_tags.py), the archive format being mutagen's.

/** The embedded identity conflicts with the expected archive path. */
export class InvalidArchivePath extends EmbedError {
	override name = "InvalidArchivePath";
}

const MAX_ART = 16 * 1024 * 1024;

/** os.path.realpath of a path that need not exist: the existing part resolved, the rest appended. */
export async function realpathLoose(path: string): Promise<string> {
	const absolute = resolve(path);
	try {
		return await realpath(absolute);
	} catch {
		const parent = dirname(absolute);
		if (parent === absolute) return absolute;
		return join(await realpathLoose(parent), basename(absolute));
	}
}

function inside(base: string, path: string): boolean {
	const rest = relative(base, path);
	return rest === "" || (!rest.startsWith("..") && !isAbsolute(rest));
}

/** validate_import_destination: IDs of a source only, and the archive path stays inside the resolved media root. */
export async function validateImportDestination(
	mediaDir: string,
	channelId: unknown,
	videoId: unknown,
	stored?: string,
): Promise<void> {
	if (typeof videoId !== "string" || !isVideoId(videoId)) throw new EmbedError("Invalid manual import video ID");
	if (typeof channelId !== "string" || !isChannelId(channelId)) {
		throw new EmbedError("Invalid manual import channel ID");
	}
	if (!stored) return;
	const base = await realpathLoose(mediaDir);
	const target = await realpathLoose(join(base, stored));
	if (!inside(base, target)) throw new EmbedError("Invalid manual import destination outside the archive");
}

const pad = (value: number, size = 2) => String(value).padStart(size, "0");

type IsoParts = { date: string; time: [number, number, number, number]; offset: string | null; dateOnly: boolean };

/** datetime.fromisoformat for the forms the archive writers produce: a date, or a date and time with offset. */
function fromIsoformat(value: unknown): IsoParts {
	if (typeof value !== "string") throw new EmbedError("fromisoformat: argument must be str");
	const match =
		/^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2})(?::(\d{2})(?::(\d{2})(?:[.,](\d+))?)?)?(Z|[+-]\d{2}(?::?\d{2}(?::?\d{2})?)?)?)?$/.exec(
			value,
		);
	if (!match) throw new EmbedError(`Invalid isoformat string: '${value}'`);
	const [, year, month, day, hour, minute, second, fraction, offset] = match;
	const date = `${year}-${month}-${day}`;
	const check = new Date(`${date}T00:00:00Z`);
	if (Number.isNaN(check.getTime()) || check.toISOString().slice(0, 10) !== date) {
		throw new EmbedError(`Invalid isoformat string: '${value}'`);
	}
	const time: IsoParts["time"] = [
		Number(hour ?? 0),
		Number(minute ?? 0),
		Number(second ?? 0),
		Number((fraction ?? "").slice(0, 6).padEnd(6, "0")),
	];
	if (time[0] > 23 || time[1] > 59 || time[2] > 59) throw new EmbedError(`Invalid isoformat string: '${value}'`);
	let normalized: string | null = null;
	if (offset) {
		if (offset === "Z") normalized = "+00:00";
		else {
			const digits = offset.slice(1).replaceAll(":", "");
			normalized = `${offset[0]}${digits.slice(0, 2)}:${digits.slice(2, 4) || "00"}${digits.length > 4 ? `:${digits.slice(4)}` : ""}`;
		}
	}
	return { date, time, offset: normalized, dateOnly: hour === undefined };
}

/** int(datetime.fromisoformat(value).timestamp()), naive values read as UTC. */
export function isoEpoch(value: unknown): number {
	const parts = fromIsoformat(value);
	const [h, m, s, micro] = parts.time;
	const offset = parts.offset ?? "+00:00";
	const sign = offset.startsWith("-") ? -1 : 1;
	const [oh, om, os] = offset.slice(1).split(":").map(Number);
	const local = Date.parse(`${parts.date}T${pad(h)}:${pad(m)}:${pad(s)}Z`) / 1000 + micro / 1_000_000;
	return Math.trunc(local - sign * ((oh ?? 0) * 3600 + (om ?? 0) * 60 + (os ?? 0)));
}

/** datetime.fromisoformat(value).isoformat() */
export function isoformat(value: unknown): string {
	const parts = fromIsoformat(value);
	const [h, m, s, micro] = parts.time;
	const time = `${pad(h)}:${pad(m)}:${pad(s)}${micro ? `.${pad(micro, 6)}` : ""}`;
	return `${parts.date}T${time}${parts.offset ?? ""}`;
}

export type EmbedDeps = Readonly<{
	database: Database;
	storage: Storage;
	python: TagPython;
	tools: ImageTools;
	/** downloads.subtitle_index and the subtitle choice of the stored settings; read before any transaction. */
	subtitleSettings: () => Promise<SubtitleSettings>;
	probe?: (path: string, options: { archived: boolean }) => Promise<Probe>;
}>;

/** A transaction as the Database that indexVideo and the subtitles expect: their work joins it. */
export function joined(tx: Executor, database: Database): Database {
	return { ...tx, kind: database.kind, transaction: (work) => work(tx), close: async () => {} };
}

/** A video document with the fields the rescan and import set. */
type ArchiveVideo = VideoDocument & { title: string; channel: ChannelData };
export type EmbeddedVideo = ArchiveVideo & { media_url: string };

/** add_archive_media: streams and duration from one local probe of an archive MP4, and its size. */
export async function archiveMedia(deps: EmbedDeps, path: string) {
	const probe =
		deps.probe ??
		((file, options) => probeMedia(file, { ...options, ffprobe: deps.tools.ffprobe, env: deps.tools.env }));
	const probed = await probe(path, { archived: true });
	return {
		streams: probed.streams,
		media_size: (await stat(path)).size,
		player: { duration: probed.duration, duration_str: durationString(probed.duration), watched: false },
	};
}

/** Restores missing cache artwork from the tags: the video thumbnail and, for a valid channel ID, channel art. */
async function restoreArtwork(deps: EmbedDeps, tags: ReadTags, videoId: string, channelId: string): Promise<void> {
	await restoreArtItem(deps, tags.cover?.bytes ?? null, deps.storage.cachePath({ kind: "video-thumb", videoId }));
	if (!isChannelId(channelId)) return;
	const art: [ArchiveArtKey, string][] = [
		["channel_banner", "banner"],
		["channel_icon", "thumb"],
		["channel_tv", "tvart"],
	];
	for (const [key, artType] of art) {
		await restoreArtItem(deps, tags.art[key], deps.storage.cachePath({ kind: "channel-art", channelId, artType }));
	}
}

/** _restore_art_item: a JPEG or PNG of at most 16 megapixels, stored as RGB JPEG only where nothing is. */
async function restoreArtItem(deps: EmbedDeps, art: Uint8Array | null, target: string): Promise<void> {
	if (
		await lstat(target).then(
			() => true,
			() => false,
		)
	)
		return;
	const resolved = await realpathLoose(target);
	if (!inside(await realpathLoose(deps.storage.cacheDir), resolved)) return;
	if (inside(await realpathLoose(deps.storage.mediaDir), resolved)) return;
	if (!art || art.length > MAX_ART) return;
	const info = await imageInfo(art, deps.tools);
	if (!info || (info.codec !== "mjpeg" && info.codec !== "png")) return;
	if (info.width * info.height > 16_000_000) return;
	const jpeg = await rgbJpeg(art, deps.tools).catch(() => null);
	if (!jpeg) return;
	const folder = dirname(target);
	await mkdir(folder, { recursive: true });
	const staging = await mkdtemp(join(folder, "tmp"));
	try {
		const path = join(staging, "art.jpg");
		await writeFile(path, jpeg);
		try {
			await link(path, target);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
		}
	} finally {
		await rm(staging, { recursive: true, force: true });
	}
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The sidecars of a video recorded on its document, and the stored subtitles updated when they changed. */
export async function indexSidecars(
	deps: EmbedDeps,
	database: Database,
	doc: EmbeddedVideo,
	paths: readonly string[],
	{ repair = false, settings }: { repair?: boolean; settings: SubtitleSettings },
): Promise<Track[] | null> {
	const subtitles = createSubtitles({
		database,
		// Archive sidecars are read from the archive; nothing is fetched.
		ytdlp: { fetchText: () => Promise.reject(new Error("sidecar indexing fetches nothing")) },
		mediaDir: deps.storage.mediaDir,
		settings,
		randSleep: async () => {},
	});
	const existing = Array.isArray(doc.subtitles) ? (doc.subtitles as Track[]) : [];
	return subtitles.indexArchiveSidecars(
		{
			youtubeId: doc.youtube_id,
			mediaUrl: doc.media_url,
			title: doc.title,
			channel: doc.channel,
			existing,
			meta: {},
		},
		paths,
		{ repair },
	);
}

/** Reads the archive block of one MP4 once and indexes from it; nothing here writes to the file. */
export function embedReader(deps: EmbedDeps, filePath: string, mediaDir = deps.storage.mediaDir) {
	let tags: Promise<ReadTags> | undefined;
	const read = () => {
		tags ??= readArchiveTags(deps.python, filePath, deps.tools.env);
		return tags;
	};

	/** _get_embedded: the decoded block, or null when the file has none. */
	async function embedded(): Promise<Record<string, unknown> | null> {
		const block = (await read()).block;
		if (block === null) return null;
		let parsed: unknown;
		try {
			parsed = JSON.parse(block);
		} catch {
			throw new EmbedError("Could not decode embedded metadata");
		}
		if (!isRecord(parsed)) throw new EmbedError("Invalid embedded metadata object");
		return parsed;
	}

	/** _static_video: the video document of the block, the tags and one probe. */
	async function staticVideo(block: Record<string, unknown>): Promise<ArchiveVideo> {
		const tagged = await read();
		const channelId = block.channel_id as string;
		const stamp =
			block.downloaded_at === null || block.downloaded_at === undefined ? null : isoEpoch(block.downloaded_at);
		const published = block.published === null || block.published === undefined ? null : isoformat(block.published);
		const doc: Record<string, unknown> = {
			youtube_id: block.video_id,
			channel: {
				channel_id: channelId,
				channel_name: block.channel_name ?? null,
				kind: block.kind,
				channel_kind: block.channel_kind,
				channel_active: true,
				channel_last_refresh: stamp || 0,
				channel_subscribed: false,
				channel_tabs: [],
			},
			active: true,
			category: block.category || [],
			date_downloaded: stamp,
			description: tagged.longDescription || tagged.description,
			published,
			tags: block.tags || [],
			title: tagged.title,
			vid_last_refresh: stamp || 0,
			vid_thumb_url: "",
			vid_type: block.video_type ?? null,
		};
		// A source with a catalog wrote its details after the version 1 keys.
		for (const key of SOURCE_DETAILS) {
			if (!Object.hasOwn(block, key)) continue;
			const value = block[key];
			doc[key] = key === "available_until" && value !== null && value !== undefined ? isoEpoch(value) : value;
		}
		Object.assign(doc, await archiveMedia(deps, filePath));
		return doc as ArchiveVideo;
	}

	/** restore_artwork: missing cover and channel art from the file; an unreadable file restores nothing. */
	async function restore(videoId: string, channelId: string): Promise<void> {
		let tagged: ReadTags;
		try {
			tagged = await read();
		} catch {
			return;
		}
		await restoreArtwork(deps, tagged, videoId, channelId);
	}

	return {
		filePath,
		restoreArtwork: restore,

		/** embedded_video_id: the identity a manual import file without an ID in its name claims. */
		async embeddedVideoId(): Promise<unknown> {
			return (await embedded())?.video_id;
		},

		/** read_metadata: the video document of a valid block, null without one; throws on anything else. */
		async readMetadata(youtubeId: string, mediaUrl?: string): Promise<ArchiveVideo | null> {
			const block = await embedded();
			if (block === null) return null;
			if (block.schema_version !== 1) throw new EmbedError("Unsupported archive metadata version");
			try {
				await validateImportDestination(mediaDir, block.channel_id, youtubeId, mediaUrl);
				if (
					block.video_id !== youtubeId ||
					(mediaUrl !== undefined && !readable(mediaUrl) && mediaUrl.split("/")[1] !== block.channel_id)
				)
					throw new EmbedError("Archive identity mismatch");
			} catch (error) {
				throw new InvalidArchivePath("Invalid archive path metadata", { cause: error });
			}
			return staticVideo(block);
		},

		/**
		 * run_index in one transaction (joining the caller's): the channel when it is not indexed (its settings
		 * never come from a file), the video with the file's size, the sidecar tracks, then missing artwork.
		 */
		async runIndex(
			database: Database,
			video: ArchiveVideo,
			subtitleFiles: readonly string[],
			settings: SubtitleSettings,
			stored?: string,
		): Promise<EmbeddedVideo> {
			return database.transaction(async (tx) => {
				const db = joined(tx, database);
				const channel = await indexChannel(db, video.channel);
				const media_url = stored ?? (await allocate(db, mediaDir, { ...video, channel }));
				if (readable(media_url)) {
					if (!media_url.startsWith(`${channel.kind}/`)) throw new EmbedError("Archive kind mismatch");
					if (channel.kind === "series") {
						const folder = media_url.split("/")[1];
						const claimed = await db.rows(
							sql`UPDATE channel SET show_folder=${folder} WHERE id=${channel.channel_id} AND (show_folder IS NULL OR show_folder=${folder}) RETURNING id`,
						);
						if (!claimed.length) throw new EmbedError("Archive show folder mismatch");
					}
				}
				const doc = indexableVideo({ ...video, media_url }, channel);
				doc.media_size = (await stat(filePath)).size;
				await indexVideo(db, toStored(doc));
				const tracks = await indexSidecars(deps, db, doc, subtitleFiles, { settings });
				if (tracks !== null) {
					doc.subtitles = tracks;
					await indexVideo(db, toStored(doc));
				}
				await restore(doc.youtube_id, doc.channel.channel_id);
				return doc;
			});
		},
	};
}

export type EmbedReader = ReturnType<typeof embedReader>;

/** index_channel: an indexed channel stays as it is; otherwise the validated block channel, unsubscribed. */
async function indexChannel(database: Database, data: ChannelData): Promise<ChannelData> {
	const validated = channelFromEmbed(data as Record<string, Json>);
	const stored = await storedChannel(database, validated.channel_id);
	if (stored) return stored;
	await saveChannel(database, toStoredChannel(validated));
	return validated;
}

/** index_video: VideoSerializer's validated fields, no URLs from the file, the player reset to unwatched. */
function indexableVideo(video: EmbeddedVideo, channel: ChannelData): EmbeddedVideo {
	const player = video.player;
	if (!isRecord(player)) throw new EmbedError("Invalid embedded player metadata");
	const data: Record<string, unknown> = {};
	for (const [key, value] of Object.entries(video)) {
		if (!["channel", "sponsorblock", "subtitles", "subtitle_failures"].includes(key)) data[key] = value;
	}
	data.vid_thumb_url = "";
	data.player = { duration: player.duration ?? null, duration_str: player.duration_str ?? null, watched: false };
	// VideoSerializer knows no source details; indexVideo checks them as it stores them.
	const details = Object.fromEntries(
		SOURCE_DETAILS.filter((key) => Object.hasOwn(video, key)).map((key) => [key, video[key]]),
	);
	return { ...videoFromEmbed(data as Record<string, Json>), ...details, channel } as EmbeddedVideo;
}

/** The serializers' representation as the model stores it: Django coerces the string refresh stamps to integers. */
export function toStored(doc: EmbeddedVideo): EmbeddedVideo {
	const refresh = doc.vid_last_refresh;
	return { ...doc, vid_last_refresh: typeof refresh === "string" ? Number(refresh) : refresh } as EmbeddedVideo;
}

function toStoredChannel(data: ChannelData): ChannelData {
	const refresh = data.channel_last_refresh;
	return { ...data, channel_last_refresh: typeof refresh === "string" ? Number(refresh) : refresh };
}
