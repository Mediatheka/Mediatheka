import {
	copyFile,
	lstat,
	mkdir,
	mkdtemp,
	readdir,
	readFile,
	realpath,
	rename,
	rm,
	unlink,
	writeFile,
} from "node:fs/promises";
import { basename, dirname, extname, join, resolve } from "node:path";
import { sql } from "drizzle-orm";
import type { JobContext } from "../../shared/jobs/index.ts";
import { type Json, pyStr } from "../../shared/lib/drf-fields.ts";
import { long2short, short2long } from "../../shared/lib/iso639.ts";
import { compareStr } from "../../shared/lib/python.ts";
import { rgbJpeg } from "../../shared/media-tools/image.ts";
import { runTool, ToolError } from "../../shared/media-tools/process.ts";
import { sourceOfId } from "../../shared/sources/index.ts";
import { videoIdInFilename, youtube } from "../../shared/sources/youtube/index.ts";
import { allocate, tryWriteLibrary } from "../../shared/storage/library.ts";
import { mediaFile } from "../../shared/storage/storage.ts";
import { ArchiveMetadataError, ArchivePublishError, prepareArchive, publishArchive } from "../downloads/archive.ts";
import { deleteDownload, recordDownloadFailure } from "../downloads/service.ts";
import { type SubtitleSettings, sidecarLanguage } from "../downloads/subtitles.ts";
import { indexVideo } from "../videos/index.ts";
import { type MaintenanceDeps, videoFromYoutube } from "./deps.ts";
import {
	type EmbeddedVideo,
	embedReader,
	InvalidArchivePath,
	indexSidecars,
	joined,
	realpathLoose,
	toStored,
	validateImportDestination,
} from "./embed.ts";
import { EmbedError } from "./embed-error.ts";
import { videoFromMetadata } from "./youtube.ts";

// django:appsettings/src/manual.py: files dropped into <cache>/import are grouped by name, identified (ID in the
// file name, the embedded block, or a .info.json), prepared (cover, subtitles, MP4) and moved into the archive as
// <channel_id>/<video_id>.mp4. A file with an intact archive block is indexed from it and moved unchanged.

const EXT_MAP: Record<string, readonly string[]> = {
	media: [".mp4", ".mkv", ".webm"],
	metadata: [".json"],
	thumb: [".jpg", ".png", ".webp"],
	subtitle: [".vtt"],
};

const IGNORED = new Set(["@eaDir", "Icon\r\r", "Network Trash Folder", "Temporary Items"]);

/** One video of the import folder, as ImportFolderScanner tracks it; false where Django keeps False. */
export type ImportItem = {
	media: string | false;
	video_id: string | false;
	metadata: string | false;
	thumb: string | false;
	subtitle: string[];
};

const template = (): ImportItem => ({ media: false, video_id: false, metadata: false, thumb: false, subtitle: [] });

/** Manual import identifies YouTube videos only; an ID another source stores is refused, not imported. */
function refuseOtherSource(id: string): void {
	const source = sourceOfId(id);
	if (source && source !== youtube) throw new EmbedError("Manual import takes YouTube videos only");
}

// A stored ID of another source at the end of a file name, alone, in brackets or after any separator (space, dot,
// dash, underscore): "ard.<id>" would otherwise end in eleven characters the YouTube heuristic takes for a video ID.
// The source name starts after a non-alphanumeric character, so "guard.<id>" is no ARD name.
const STORED_ID_AT_END = /(?<![A-Za-z0-9])([a-z][a-z0-9]*\.[A-Za-z0-9_-]+)\]?$/;

/** Refuses a file name that ends in a stored ID of a source other than YouTube. */
export function refuseOtherSourceName(path: string): void {
	const found = STORED_ID_AT_END.exec(basename(splitext(path)[0]));
	if (found) refuseOtherSource(found[1] as string);
}

/** os.path.splitext: the last extension of the name, a leading dot not counting. */
export function splitext(path: string): [string, string] {
	const name = basename(path);
	const ext = extname(name.replace(/^\.+/, (dots) => "_".repeat(dots.length)));
	return ext ? [path.slice(0, -ext.length), ext] : [path, ""];
}

/** str.rstrip(chars): Django names extracted covers with it, which strips characters, not a suffix. */
function rstripChars(text: string, chars: string): string {
	let end = text.length;
	while (end > 0 && chars.includes(text[end - 1] as string)) end -= 1;
	return text.slice(0, end);
}

/** _detect_base_name: language and .info secondary extensions belong to the base name. */
export function detectBaseName(path: string): [string, string] {
	const [raw, ext] = splitext(path);
	const [base, ext2] = splitext(raw);
	if (sidecarLanguage(path)) return [base, ext];
	if (ext2 && (short2long(ext2.replace(/^\.+|\.+$/g, "")) || ext2 === ".info")) return [base, ext];
	return [raw, ext];
}

function detectType(ext: string): keyof ImportItem | null {
	for (const [kind, extensions] of Object.entries(EXT_MAP)) {
		if (extensions.includes(ext.toLowerCase())) return kind as keyof ImportItem;
	}
	return null;
}

/** match_files: files of one base name, in sorted order, form one video. */
export function matchFiles(files: readonly string[]): ImportItem[] {
	const items: ImportItem[] = [];
	let current = template();
	let lastBase: string | false = false;
	for (const path of files) {
		const [base, ext] = detectBaseName(path);
		const kind = detectType(ext);
		if (!kind) continue;
		if (base !== lastBase) {
			if (lastBase) items.push(current);
			current = template();
			lastBase = base;
		}
		if (kind === "subtitle") current.subtitle.push(path);
		else (current as Record<string, unknown>)[kind] = path;
	}
	if (current.media) items.push(current);
	return items;
}

/** _extract_id_from_filename: the YouTube video ID a file name ends in; imports are YouTube videos. */
export function idFromFilename(path: string): string | false {
	const [base] = splitext(path);
	const videoId = videoIdInFilename(base);
	if (videoId !== null) return videoId;
	console.log(`id extraction failed from filename: ${path}`);
	return false;
}

type Stream = Record<string, unknown> & { tags?: Record<string, unknown> };

export function createImporter(
	deps: MaintenanceDeps,
	{ ignoreError = false, task }: { ignoreError?: boolean; task?: JobContext } = {},
) {
	const importDir = join(deps.storage.cacheDir, "import");
	const mediaDir = deps.storage.mediaDir;
	const tools = deps.tools;
	let toImport: ImportItem[] = [];
	// Read once: the import runs in a transaction, which must not wait for another connection.
	let subtitleSettings: SubtitleSettings;

	async function tool(executable: string | undefined, fallback: string, args: string[]) {
		return runTool(executable ?? fallback, args, { env: tools.env });
	}

	/** _get_streams: ffprobe's stream list; a failing ffprobe throws. */
	async function streams(path: string): Promise<Stream[]> {
		const result = await tool(tools.ffprobe, "ffprobe", [
			"-v",
			"error",
			"-show_streams",
			"-print_format",
			"json",
			path,
		]);
		if (result.code !== 0) throw new ToolError(`ffprobe could not read ${path}`);
		const parsed = JSON.parse(result.stdout.toString("utf8")) as { streams?: Stream[] };
		return parsed.streams ?? [];
	}

	async function ffmpeg(args: string[], { check }: { check: boolean }) {
		const result = await tool(tools.ffmpeg, "ffmpeg", args);
		if (check && result.code !== 0) {
			throw new ToolError(`ffmpeg failed: ${result.stderr.trim().split("\n").at(-1) ?? ""}`);
		}
	}

	/** _dump_thumb: the cover embedded in an MKV attachment or an MP4 picture stream, when no image came along. */
	async function dumpThumb(item: ImportItem) {
		if (item.thumb || !item.media) return;
		const media = item.media;
		const [, ext] = splitext(media);
		let path: string | false = false;
		if (ext === ".mkv") {
			const attachments = (await streams(media)).filter((stream) => stream.codec_type === "attachment");
			for (const [idx, stream] of attachments.entries()) {
				const tags = (stream.tags ?? {}) as Record<string, unknown>;
				if ("mimetype" in tags && String(tags.filename).startsWith("cover")) {
					path = `${rstripChars(media, ext)}${splitext(String(tags.filename))[1]}`;
					await ffmpeg(["-v", "quiet", `-dump_attachment:t:${idx}`, path, "-i", media], { check: false });
					break;
				}
			}
		} else if (ext === ".mp4") {
			const type = (await streams(media))
				.map((stream) => stream.codec_name)
				.find((codec) => ["png", "jpg", "mjpeg"].includes(String(codec)));
			if (type) {
				path = `${rstripChars(media, ext)}.${String(type)}`;
				await ffmpeg(["-i", media, "-map", "0:v", "-map", "-0:V", "-c", "copy", path], { check: true });
			}
		}
		if (path) item.thumb = path;
	}

	/** _convert_thumb: every cover becomes RGB JPEG (Pillow there, ffmpeg here). */
	async function convertThumb(item: ImportItem) {
		if (!item.thumb) return;
		const [base, ext] = splitext(item.thumb);
		if (ext === ".jpg") return;
		const jpeg = await rgbJpeg(new Uint8Array(await readFile(item.thumb)), tools);
		if (!jpeg) throw new ToolError(`cannot identify image file ${item.thumb}`);
		const path = `${base}.jpg`;
		await writeFile(path, jpeg);
		await unlink(item.thumb);
		item.thumb = path;
	}

	/** _get_subtitles: subtitle streams of the media file as <base>.<lang>.vtt, when none came along. */
	async function getSubtitles(item: ImportItem) {
		if (item.subtitle.length > 0 || !item.media) return;
		const media = item.media;
		const found = await streams(media);
		const [base, ext] = splitext(media);
		if (ext === ".webm") {
			console.log(`${media}: subtitle extract from webm not supported`);
			return;
		}
		for (const [idx, stream] of found.entries()) {
			if (stream.codec_type !== "subtitle") continue;
			const language = stream.tags?.language;
			if (language === undefined) throw new ToolError(`${media}: subtitle stream ${idx} has no language`);
			const path = `${base}.${long2short(String(language)) ?? "None"}.vtt`;
			await ffmpeg(["-i", media, "-map", `0:${idx}`, path], { check: true });
			item.subtitle.push(path);
		}
	}

	/** _convert_video: anything but MP4 is converted by ffmpeg, and the original removed. */
	async function convertVideo(item: ImportItem) {
		if (!item.media) return;
		const [base, ext] = splitext(item.media);
		if (ext === ".mp4") return;
		const path = `${base}.mp4`;
		await ffmpeg(["-i", item.media, path, "-loglevel", "warning", "-stats"], { check: true });
		await unlink(item.media);
		item.media = path;
	}

	async function prepareFiles(item: ImportItem) {
		await dumpThumb(item);
		await convertThumb(item);
		await getSubtitles(item);
		await convertVideo(item);
	}

	/** _detect_youtube_id: the file name, an embedded block of an MP4, then the .info.json. */
	async function detectYoutubeId(item: ImportItem) {
		const path = item.media as string;
		refuseOtherSourceName(path);
		let videoId = idFromFilename(path);
		if (!videoId && path.toLowerCase().endsWith(".mp4")) {
			let embedded: unknown = null;
			try {
				embedded = await embedReader(deps, path).embeddedVideoId();
			} catch {
				embedded = null;
			}
			if (typeof embedded === "string") refuseOtherSource(embedded);
			if (typeof embedded === "string" && youtube.isVideoId(embedded)) videoId = embedded;
		}
		if (!videoId && typeof item.metadata === "string") {
			const parsed = JSON.parse(await readFile(item.metadata, "utf8")) as Record<string, unknown>;
			if (!Object.hasOwn(parsed, "id")) throw new EmbedError("'id'");
			videoId = parsed.id as string;
		}
		if (!videoId) throw new EmbedError("failed to find video id");
		refuseOtherSource(videoId);
		item.video_id = videoId;
	}

	/** _validate_identity: metadata of this video ID that names a valid archive path. */
	async function validateIdentity(item: ImportItem, metadata: unknown) {
		if (
			typeof metadata !== "object" ||
			metadata === null ||
			(metadata as Record<string, unknown>).id !== item.video_id
		) {
			throw new EmbedError("Invalid manual import metadata for this video ID");
		}
		const channelId = (metadata as Record<string, unknown>).channel_id;
		await validateImportDestination(mediaDir, channelId, item.video_id);
		refuseOtherSource(channelId as string);
	}

	/** validate_input: the .info.json that came along, checked before it is used. */
	async function validateInput(item: ImportItem): Promise<Record<string, unknown> | null> {
		if (!item.metadata) return null;
		let metadata: unknown;
		try {
			metadata = JSON.parse(await readFile(item.metadata, "utf8"));
		} catch (error) {
			throw new EmbedError("Invalid manual import sidecar", { cause: error });
		}
		await validateIdentity(item, metadata);
		return metadata as Record<string, unknown>;
	}

	/** _build_video: the .info.json when it came along, else YouTube; streams and shorts by their URLs. */
	async function buildVideo(
		item: ImportItem,
		sidecar: Record<string, unknown> | null,
		database: Parameters<typeof videoFromMetadata>[1],
	) {
		const videoId = item.video_id as string;
		let meta: Record<string, unknown>;
		let doc: EmbeddedVideo;
		try {
			if (sidecar) meta = { ...sidecar, thumbnail: null };
			else {
				const found = await videoFromYoutube(deps, videoId);
				if (!found) throw new EmbedError("No video metadata extracted");
				await validateIdentity(item, found);
				meta = found;
			}
			doc = await videoFromMetadata(deps, database, videoId, meta, item.media as string, { archived: false });
		} catch (error) {
			throw new EmbedError(`[${videoId}] metadata build failed`, { cause: error });
		}
		const live = meta.live_status;
		if (live === "was_live" || live === "post_live" || live === "is_live") doc.vid_type = "streams";
		else if (String(meta.webpage_url || "").includes(`/shorts/${videoId}`)) doc.vid_type = "shorts";
		return { doc, meta };
	}

	/** _cache_thumbnail: the imported cover, else the one from the metadata (or the placeholder). */
	async function cacheThumbnail(item: ImportItem, doc: EmbeddedVideo) {
		const target = deps.thumbs.path(doc.youtube_id);
		if (item.thumb) {
			await mkdir(dirname(target), { recursive: true });
			if (resolve(item.thumb) !== resolve(target)) await copyFile(item.thumb, target);
		} else {
			await deps.thumbs.download(doc.youtube_id, doc.vid_thumb_url as string);
		}
	}

	/** _move_to_archive: subtitles are staged beside the destination and replace nothing but regular files. */
	async function moveToArchive(item: ImportItem, doc: EmbeddedVideo) {
		await validateImportDestination(mediaDir, doc.channel.channel_id, doc.youtube_id, doc.media_url);
		const destination = mediaFile(mediaDir, doc.media_url);
		const [base] = splitext(destination);
		const subtitles = new Map<string, string>();
		for (const subtitle of item.subtitle) {
			const lang = sidecarLanguage(subtitle);
			const isLink = await lstat(subtitle).then(
				(info) => info.isSymbolicLink(),
				() => false,
			);
			if (lang && !isLink) subtitles.set(`${base}.${lang}.vtt`, subtitle);
		}
		const source = item.media as string;
		if (subtitles.size === 0) {
			await publishArchive(source, destination);
			return;
		}
		const folder = dirname(destination);
		await mkdir(folder, { recursive: true });
		const staging = await mkdtemp(join(folder, "tmp"));
		try {
			const staged = new Map<string, string>();
			for (const [target, subtitle] of subtitles) {
				const existing = await lstat(target).catch(() => null);
				if (existing && (existing.isSymbolicLink() || !existing.isFile())) {
					throw new ArchivePublishError("Invalid archive subtitle path");
				}
				const copy = join(staging, basename(target));
				await copyFile(subtitle, copy);
				staged.set(target, copy);
			}
			await publishArchive(source, destination);
			for (const [target, copy] of staged) await rename(copy, target);
		} finally {
			await rm(staging, { recursive: true, force: true });
		}
	}

	/** _import_embedded: a file whose archive block is intact is indexed from it and moved as it is. */
	async function importEmbedded(
		item: ImportItem,
		database: Parameters<typeof videoFromMetadata>[1],
		existing?: string,
	): Promise<boolean> {
		const reader = embedReader(deps, item.media as string, mediaDir);
		let doc: EmbeddedVideo;
		try {
			const embedded = await reader.readMetadata(item.video_id as string);
			if (embedded === null) return false;
			doc = await savepoint(database, () =>
				reader.runIndex(database, embedded, item.subtitle, subtitleSettings, existing),
			);
		} catch (error) {
			if (error instanceof InvalidArchivePath) throw error;
			return false;
		}
		await moveToArchive(item, doc);
		return true;
	}

	/** _run_import: embedded block first; otherwise prepare, describe, tag the file, index, and move it. */
	async function runImport(item: ImportItem, database: Parameters<typeof videoFromMetadata>[1]): Promise<boolean> {
		const [row] = await database.rows(sql`SELECT media_url FROM video WHERE id=${item.video_id}`);
		const existing = row ? String(row.media_url) : undefined;
		if (await importEmbedded(item, database, existing)) return true;
		const sidecar = await validateInput(item);
		await prepareFiles(item);
		let built: Awaited<ReturnType<typeof buildVideo>>;
		try {
			built = await buildVideo(item, sidecar, database);
		} catch (error) {
			if (!ignoreError) throw error;
			return false;
		}
		const { doc, meta } = built;
		doc.media_url = existing ?? (await allocate(database, mediaDir, doc));
		await cacheThumbnail(item, doc);
		const provenance = sidecar?._version;
		const version =
			typeof provenance === "object" && provenance !== null && !Array.isArray(provenance)
				? (((provenance as Record<string, unknown>).version as string | null | undefined) ?? null)
				: null;
		doc.media_size = await prepareArchive(
			{ python: deps.python, tools, isPlaceholder: (bytes) => deps.thumbs.isPlaceholder(bytes) },
			item.media as string,
			doc as never,
			sidecar ? meta : { ...meta, format_id: null },
			deps.thumbs.path(doc.youtube_id),
			{ ytdlpVersion: version },
		);
		await indexVideo(database, toStored(doc));
		const tracks = await indexSidecars(deps, database, doc, item.subtitle, { settings: subtitleSettings });
		if (tracks !== null) {
			doc.subtitles = tracks;
			await indexVideo(database, toStored(doc));
		}
		await moveToArchive(item, doc);
		return true;
	}

	/** _cleanup: the leftovers of an imported video, and its queue row. */
	async function cleanup(item: ImportItem) {
		for (const path of [item.media, item.metadata, item.thumb, ...item.subtitle]) {
			if (path) await rm(path, { force: true });
		}
		await deleteDownload(deps.database, item.video_id as string);
	}

	/** ManualImport.run: one transaction; a failed archive step is recorded on the video's pending row. */
	async function run(item: ImportItem) {
		const media = await realpathLoose(mediaDir);
		const source = await realpath(item.media as string).catch(() => resolve(item.media as string));
		if (source === media || source.startsWith(`${media}/`)) {
			throw new EmbedError("Invalid manual import source inside the archive");
		}
		let imported: boolean;
		try {
			imported = await deps.database.transaction((tx) => runImport(item, joined(tx, deps.database)));
		} catch (error) {
			if (error instanceof ArchiveMetadataError || error instanceof ArchivePublishError) {
				await recordDownloadFailure(deps.database, item.video_id as string, error.message);
			}
			throw error;
		}
		if (imported) {
			await tryWriteLibrary(deps.database, deps.storage, item.video_id as string);
			await cleanup(item);
		}
	}

	return {
		get toImport() {
			return toImport;
		},

		/** get_all_files: the import folder without hidden files and NAS clutter, sorted. */
		async allFiles(): Promise<string[]> {
			const names = (await readdir(importDir)).filter((name) => !name.startsWith(".") && !IGNORED.has(name));
			return names.map((name) => join(importDir, name)).sort(compareStr);
		},

		/** scan: match, then import video by video. Returns what it imported, as Django's task result shows it. */
		async scan(): Promise<string> {
			if (task) await task.progress(["Scanning your import folder."]);
			subtitleSettings = await deps.subtitleSettings();
			toImport = matchFiles(await this.allFiles());
			for (const [idx, item] of toImport.entries()) {
				if (!item.media) {
					console.log(`${pyStr(item as unknown as Json)}: no matching media file found.`);
					throw new EmbedError("no matching media file found");
				}
				if (task) {
					let name = basename(item.media);
					if (name.length > 50) name = `${name.slice(0, 50)}...`;
					await task.progress([`Import queue processing video ${idx + 1}/${toImport.length}`, name], {
						progress: (idx + 1) / toImport.length,
					});
				}
				await detectYoutubeId(item);
				console.log(`manual import: ${pyStr(item as unknown as Json)}`);
				await run(item);
			}
			return pyStr(toImport as unknown as Json);
		},
	};
}

/** A savepoint, as Django's nested atomic block: a failed embedded import leaves the outer transaction usable. */
async function savepoint<T>(database: Parameters<typeof videoFromMetadata>[1], work: () => Promise<T>): Promise<T> {
	await database.rows(sql`SAVEPOINT manual_import_embedded`);
	try {
		const result = await work();
		await database.rows(sql`RELEASE SAVEPOINT manual_import_embedded`);
		return result;
	} catch (error) {
		await database.rows(sql`ROLLBACK TO SAVEPOINT manual_import_embedded`);
		throw error;
	}
}

/** The manual_import task. */
export async function manualImport(deps: MaintenanceDeps, ignoreError: boolean, task?: JobContext): Promise<string> {
	return createImporter(deps, { ignoreError, task }).scan();
}
