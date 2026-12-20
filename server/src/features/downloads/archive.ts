import { randomUUID } from "node:crypto";
import { copyFile, link, mkdir, mkdtemp, open, readFile, rename, rm, unlink } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { ChannelKind } from "../../shared/kinds.ts";
import {
	type ArchiveCover,
	type Chapter,
	copyWithChapters,
	type TagPython,
	writeArchiveTags,
} from "../../shared/media-tools/archive-tags.ts";
import { type ImageTools, imageInfo, rgbJpeg } from "../../shared/media-tools/image.ts";
import { videoUrl } from "../../shared/sources/index.ts";
import { SOURCE_DETAILS } from "../videos/index.ts";

// django:video/src/archive_metadata.py: the static, versioned metadata written into an archive MP4 once at
// download, staged beside the input so a failure leaves it intact, then published by one atomic rename.

/** The staged MP4 could not be prepared for archiving. */
export class ArchiveMetadataError extends Error {
	override name = "ArchiveMetadataError";
}

/** The archive thumbnail is missing or unusable. */
export class ArchiveCoverError extends ArchiveMetadataError {
	override name = "ArchiveCoverError";
}

/** The prepared MP4 could not be published. */
export class ArchivePublishError extends Error {
	override name = "ArchivePublishError";
}

function pad(value: number, size = 2): string {
	return String(value).padStart(size, "0");
}

/** datetime.isoformat() of a UTC instant, "+00:00" written as "Z"; microseconds only when there are any. */
function isoUtc(epochSeconds: number): string {
	let seconds = Math.floor(epochSeconds);
	let micros = Math.round((epochSeconds - seconds) * 1_000_000);
	if (micros === 1_000_000) {
		seconds += 1;
		micros = 0;
	}
	const date = new Date(seconds * 1000);
	const base = `${date.getUTCFullYear()}-${pad(date.getUTCMonth() + 1)}-${pad(date.getUTCDate())}T${pad(date.getUTCHours())}:${pad(date.getUTCMinutes())}:${pad(date.getUTCSeconds())}`;
	return `${base}${micros ? `.${pad(micros, 6)}` : ""}Z`;
}

/**
 * _iso_datetime: epoch seconds (or a numeric string) become a UTC instant; a 10-character string is a date;
 * other ISO strings are read as UTC when they carry no offset.
 */
export function isoDatetime(value: unknown): string | null {
	if (value === null || value === undefined) return null;
	if (typeof value === "number") return isoUtc(value);
	if (typeof value !== "string") throw new TypeError("not a date");
	const numeric = Number(value.trim());
	if (value.trim() !== "" && Number.isFinite(numeric)) return isoUtc(numeric);
	if (value.length === 10 && /^\d{4}-\d{2}-\d{2}$/.test(value)) return value;
	const match = /^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2}(?::\d{2}(?:\.\d{1,6})?)?)(Z|[+-]\d{2}:\d{2})?$/.exec(value);
	if (!match) throw new RangeError(`Invalid isoformat string: '${value}'`);
	const instant = Date.parse(`${match[1]}T${match[2]}${match[3] ?? "Z"}`);
	if (Number.isNaN(instant)) throw new RangeError(`Invalid isoformat string: '${value}'`);
	const fraction = /\.(\d{1,6})/.exec(match[2] ?? "")?.[1] ?? "";
	return isoUtc(Math.floor(instant / 1000) + Number(`0.${fraction.padEnd(6, "0")}`));
}

/** What the archive block reads of the video document. */
export type ArchiveVideo = {
	youtube_id: string;
	title: string;
	description?: string | null;
	published: unknown;
	date_downloaded: unknown;
	tags?: unknown;
	category?: unknown;
	vid_type: string;
	channel: { channel_id: string; channel_name: string; kind?: ChannelKind };
	/** The details of a source with a catalog (SOURCE_DETAILS); a YouTube video has none. */
	variant?: unknown;
	season?: unknown;
	episode?: unknown;
	available_until?: unknown;
};

function stringOr(value: unknown): string | null {
	return typeof value === "string" && value !== "" ? value : null;
}

/** _archive_block: schema version 1, keys in Django's order. */
export function archiveBlock(video: ArchiveVideo, source: Record<string, unknown>, ytdlpVersion: string | null) {
	const channel = video.channel;
	const handle = source.uploader_id;
	const requested = Array.isArray(source.requested_formats) ? source.requested_formats : [];
	const language =
		stringOr(source.language) ??
		requested
			.map((item) => (typeof item === "object" && item !== null ? (item as Record<string, unknown>) : {}))
			.filter((item) => item.acodec !== "none" && stringOr(item.language))
			.map((item) => item.language as string)[0] ??
		null;
	const timestamp = source.timestamp;
	return {
		schema_version: 1,
		video_id: video.youtube_id,
		video_url: videoUrl(video.youtube_id),
		channel_id: channel.channel_id,
		channel_name: stringOr(source.channel) ?? stringOr(source.uploader) ?? channel.channel_name,
		channel_handle: typeof handle === "string" && handle.startsWith("@") ? handle : null,
		published: isoDatetime(timestamp ? timestamp : video.published),
		tags: Array.isArray(video.tags) && video.tags.length > 0 ? video.tags : [],
		category: Array.isArray(video.category) && video.category.length > 0 ? video.category : [],
		language,
		video_type: video.vid_type,
		downloaded_at: isoDatetime(video.date_downloaded),
		format_id: source.format_id ?? null,
		yt_dlp_version: ytdlpVersion,
		kind: channel.kind ?? "channel",
		...sourceDetails(video),
	};
}

/**
 * The source's details after the version 1 keys, only for a video that has them, so a YouTube block stays as it
 * was; a rescan restores them from here. available_until is a UTC instant like the other times.
 */
function sourceDetails(video: ArchiveVideo): Record<string, unknown> {
	if (!SOURCE_DETAILS.some((key) => Object.hasOwn(video, key))) return {};
	return {
		variant: video.variant ?? null,
		season: video.season ?? null,
		episode: video.episode ?? null,
		available_until: isoDatetime(video.available_until ?? null),
	};
}

/**
 * read_archive_cover: a complete JPEG or PNG is kept as it is, any other image becomes JPEG; the placeholder
 * artwork is refused when a real cover is required.
 */
export async function readArchiveCover(
	path: string,
	{
		requireRealCover,
		isPlaceholder,
		tools,
	}: { requireRealCover: boolean; isPlaceholder: (bytes: Uint8Array) => Promise<boolean>; tools: ImageTools },
): Promise<ArchiveCover> {
	let artwork: Uint8Array;
	try {
		artwork = new Uint8Array(await readFile(path));
	} catch {
		throw new ArchiveCoverError("No usable video thumbnail to archive");
	}
	const info = await imageInfo(artwork, tools);
	if (!info) throw new ArchiveCoverError("No usable video thumbnail to archive");
	const jpeg = info.codec === "mjpeg";
	if (jpeg && !Buffer.from(artwork).includes(Buffer.from([0xff, 0xd9]))) {
		throw new ArchiveCoverError("No usable video thumbnail to archive");
	}
	if (requireRealCover && (await isPlaceholder(artwork))) {
		throw new ArchiveCoverError("No usable video thumbnail to archive");
	}
	if (info.codec === "png") return { bytes: artwork, format: "png" };
	if (jpeg) return { bytes: artwork, format: "jpeg" };
	const converted = await rgbJpeg(artwork, tools);
	if (!converted) throw new ArchiveCoverError("No usable video thumbnail to archive");
	return { bytes: converted, format: "jpeg" };
}

async function fsyncSize(path: string): Promise<number> {
	const handle = await open(path, "r");
	try {
		await handle.sync();
		return (await handle.stat()).size;
	} finally {
		await handle.close();
	}
}

export type ArchiveDeps = Readonly<{
	python: TagPython;
	tools: ImageTools;
	isPlaceholder: (bytes: Uint8Array) => Promise<boolean>;
}>;

/**
 * VideoDownloader's prepare_archive: copies the cached MP4 (with the chapters, when yt-dlp found any) into a
 * staging folder beside it, writes the tags there and replaces the cached file only when everything worked.
 * Returns the new size.
 */
export async function prepareArchive(
	deps: ArchiveDeps,
	path: string,
	video: ArchiveVideo,
	source: Record<string, unknown>,
	coverPath: string,
	{ ytdlpVersion, requireRealCover = false }: { ytdlpVersion: string | null; requireRealCover?: boolean },
): Promise<number> {
	const cover = await readArchiveCover(coverPath, {
		requireRealCover,
		isPlaceholder: deps.isPlaceholder,
		tools: deps.tools,
	});
	const staging = await mkdtemp(join(dirname(path), "tmp"));
	try {
		const output = join(staging, "archive.mp4");
		let size: number;
		try {
			const chapters = Array.isArray(source.chapters) ? (source.chapters as Chapter[]) : [];
			if (chapters.length > 0)
				await copyWithChapters(path, output, chapters, { ffmpeg: deps.tools.ffmpeg, env: deps.tools.env });
			else await copyFile(path, output);
			const block = archiveBlock(video, source, ytdlpVersion);
			const description = typeof video.description === "string" ? video.description : "";
			await writeArchiveTags(
				deps.python,
				output,
				{
					title: video.title,
					channelName: block.channel_name,
					description,
					published: block.published,
					block,
					cover,
				},
				deps.tools.env,
			);
			size = await fsyncSize(output);
		} catch (error) {
			throw new ArchiveMetadataError("Could not write MP4 archive metadata", { cause: error });
		}
		try {
			await rename(output, path);
		} catch (error) {
			throw new ArchiveMetadataError("Could not finalize cached MP4 archive metadata", { cause: error });
		}
		return size;
	} finally {
		await rm(staging, { recursive: true, force: true });
	}
}

/**
 * publish_archive: one atomic rename into the archive; across devices a copy is staged in the destination folder
 * first. Removing the cached file afterwards may fail without undoing the publication.
 */
export async function publishArchive(source: string, destination: string): Promise<void> {
	const folder = dirname(destination);
	try {
		await mkdir(folder, { recursive: true });
		try {
			await rename(source, destination);
			return;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "EXDEV") throw error;
		}
		const staging = await mkdtemp(join(folder, ".archive-"));
		try {
			const copy = join(staging, "video.mp4");
			await copyFile(source, copy);
			await fsyncSize(copy);
			await rename(copy, destination);
		} finally {
			await rm(staging, { recursive: true, force: true });
		}
	} catch (error) {
		throw new ArchivePublishError("Could not publish MP4 to the archive", { cause: error });
	}
	try {
		await unlink(source);
	} catch {
		console.warn("Could not remove cached MP4 after publishing archive");
	}
}

/** Writes a file that must not replace an existing one: staged, then hard-linked into place. */
export async function publishNew(path: string, content: string): Promise<boolean> {
	const folder = dirname(path);
	await mkdir(folder, { recursive: true });
	const staging = await mkdtemp(join(folder, ".subtitle-"));
	try {
		const staged = join(staging, `${randomUUID()}.vtt`);
		const handle = await open(staged, "w");
		try {
			await handle.writeFile(content, "utf8");
		} finally {
			await handle.close();
		}
		try {
			await link(staged, path);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
			throw error;
		}
		return true;
	} finally {
		await rm(staging, { recursive: true, force: true });
	}
}
