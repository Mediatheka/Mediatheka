import { readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import { sql } from "drizzle-orm";
import type { JobContext } from "../../shared/jobs/index.ts";
import { countOf } from "../../shared/lib/plural.ts";
import { compareStr } from "../../shared/lib/python.ts";
import { catalogOf } from "../../shared/sources/index.ts";
import { info, readable, stem, writeLibrary } from "../../shared/storage/library.ts";
import { mediaFile, VIDEO_FOLDERS } from "../../shared/storage/storage.ts";
import { deleteDownload } from "../downloads/service.ts";
import { type SubtitleSettings, sidecarLanguage, type Track } from "../downloads/subtitles.ts";
import { indexVideo } from "../videos/index.ts";
import { type MaintenanceDeps, randSleep, videoFromYoutube } from "./deps.ts";
import {
	type EmbeddedVideo,
	type EmbedReader,
	embedReader,
	indexSidecars,
	joined,
	toStored,
	validateImportDestination,
} from "./embed.ts";
import { EmbedError } from "./embed-error.ts";
import { videoFromMetadata } from "./youtube.ts";

// Read media and WebVTT sidecars without following links.
// Drop missing videos unless an account has watch history for them.

/** A failure the rescan stops on unless it ignores errors (Django's ValueError). */
export class RescanError extends Error {
	override name = "RescanError";
}

type Pair = { id: string; url: string };
const key = (id: string, url: string) => JSON.stringify([id, url]);

export function createScanner(
	deps: MaintenanceDeps,
	{ ignoreError = false, task }: { ignoreError?: boolean; task?: JobContext } = {},
) {
	const mediaDir = deps.storage.mediaDir;
	const toDelete = new Map<string, Pair>();
	const toIndex = new Map<string, Pair>();
	const failed: [string, string][] = [];
	let indexed = new Map<string, string>();
	let copies = new Map<string, number>();
	const sidecars = new Map<string, string[]>();
	const missingCovers = new Set<string>();
	const missingSidecars = new Map<string, string[]>();
	// Read once: indexing runs in transactions, which must not wait for another connection.
	let subtitleSettings: SubtitleSettings;

	async function progress(lines: string[], options: Parameters<JobContext["progress"]>[1] = {}) {
		if (task) await task.progress(lines, options);
	}

	/** _get_downloaded: owner and season folders, regular files only (no link is followed). */
	async function getDownloaded(idsByPath: Map<string, string>): Promise<Map<string, Pair>> {
		await progress(["Scan your filesystem for videos."]);
		const downloaded = new Map<string, Pair>();
		for (const folder of await readdir(mediaDir, { withFileTypes: true })) {
			if (!folder.isDirectory() || !VIDEO_FOLDERS.some((name) => name === folder.name)) continue;
			for (const channel of await readdir(join(mediaDir, folder.name), { withFileTypes: true })) {
				if (!channel.isDirectory()) continue;
				const dirs = [`${folder.name}/${channel.name}`];
				for (const dir of dirs) {
					for (const entry of await readdir(join(mediaDir, dir), { withFileTypes: true })) {
						const url = `${dir}/${entry.name}`;
						if (entry.isDirectory() && folder.name === "series" && dirs[0] === dir && /^Season \d+$/.test(entry.name))
							dirs.push(url);
						if (!entry.isFile()) continue;
						if (entry.name.endsWith(".mp4")) {
							let id = idsByPath.get(url);
							if (!id && readable(url)) {
								try {
									const embedded = await embedReader(deps, mediaFile(mediaDir, url), mediaDir).embeddedVideoId();
									if (typeof embedded === "string") id = embedded;
								} catch {
									/* Report unreadable files during indexing. */
								}
							}
							id ??= entry.name.slice(0, -4);
							downloaded.set(key(id, url), { id, url });
						} else if (sidecarLanguage(entry.name)) {
							const media = `${url.split(".").slice(0, -2).join(".")}.mp4`;
							sidecars.set(media, [...(sidecars.get(media) ?? []), join(mediaDir, url)]);
						}
					}
				}
			}
		}
		return downloaded;
	}

	/** _find_missing_assets: unchanged rows are repaired only for a missing cover or an unindexed sidecar. */
	async function findMissingAssets(
		rows: { id: string; url: string; tracks: unknown }[],
		downloaded: Map<string, Pair>,
	) {
		const unchanged = rows.filter((row) => downloaded.has(key(row.id, row.url)));
		const indexText = Boolean(subtitleSettings.subtitle_index);
		const withSidecars = unchanged.filter((row) => (sidecars.get(row.url) ?? []).length > 0).map((row) => row.id);
		const fragments = new Set<string>();
		if (withSidecars.length > 0) {
			const found = await deps.database.rows(sql`
				SELECT DISTINCT video_id, language FROM subtitle_fragment
				WHERE video_id IN (${sql.join(
					withSidecars.map((id) => sql`${id}`),
					sql`, `,
				)})
			`);
			for (const row of found) fragments.add(key(String(row.video_id), String(row.language)));
		}
		missingCovers.clear();
		missingSidecars.clear();
		for (const row of unchanged) {
			if (readable(row.url)) {
				const path = mediaFile(mediaDir, row.url);
				if (
					!(await info(`${stem(path)}.nfo`))?.isFile() ||
					!(await info(`${stem(path)}.jpg`))?.isFile() ||
					(row.url.startsWith("series/") &&
						(!(await info(join(path, "..", "season.nfo")))?.isFile() ||
							!(await info(join(path, "..", "..", "tvshow.nfo")))?.isFile()))
				)
					toIndex.set(key(row.id, row.url), row);
			}
			const thumb = deps.storage.cachePath({ kind: "video-thumb", videoId: row.id });
			if (
				!(await stat(thumb).then(
					(info) => info.isFile(),
					() => false,
				))
			) {
				missingCovers.add(row.id);
				toIndex.set(key(row.id, row.url), row);
			}
			const tracks = Array.isArray(row.tracks) ? row.tracks : [];
			const langs = new Set(
				tracks
					.filter((track) => typeof track === "object" && track !== null && !Array.isArray(track))
					.map((track) => (track as Track).lang),
			);
			const missing = (sidecars.get(row.url) ?? []).filter((path) => {
				const lang = sidecarLanguage(path) as string;
				return !langs.has(lang) || (indexText && !fragments.has(key(row.id, lang)));
			});
			if (missing.length > 0) {
				missingSidecars.set(row.id, missing);
				toIndex.set(key(row.id, row.url), row);
			}
		}
	}

	/** _repair_existing: restores the missing cover and indexes the missing sidecars of an unchanged row. */
	async function repairExisting(reader: EmbedReader, videoId: string) {
		const [row] = await deps.database.rows(sql`
			SELECT v.id, v.title, v.media_url, v.metadata -> 'subtitles' AS subtitles, c.id AS channel_id,
				c.name AS channel_name
			FROM video v JOIN channel c ON c.id = v.channel_id WHERE v.id = ${videoId}
		`);
		if (!row) return;
		const channelId = String(row.channel_id);
		if (missingCovers.has(videoId)) await reader.restoreArtwork(videoId, channelId);
		if (readable(String(row.media_url))) await writeLibrary(deps.database, deps.storage, videoId, false);
		const missing = missingSidecars.get(videoId);
		if (!missing) return;
		const doc = {
			youtube_id: videoId,
			title: String(row.title),
			media_url: String(row.media_url),
			channel: { channel_id: channelId, channel_name: String(row.channel_name) },
			subtitles: Array.isArray(row.subtitles) ? row.subtitles : [],
		} as EmbeddedVideo;
		await deps.database.transaction(async (tx) => {
			const db = joined(tx, deps.database);
			const tracks = await indexSidecars(deps, db, doc, [...missing].sort(compareStr), {
				repair: true,
				settings: subtitleSettings,
			});
			if (tracks === null) return;
			// save_to_db of the unchanged document with the new track list.
			await tx.rows(sql`
				UPDATE video SET metadata = jsonb_set(metadata, '{subtitles}', ${JSON.stringify(tracks)}::jsonb)
				WHERE id = ${videoId}
			`);
		});
	}

	/** _index_from_embed: null when the block restored the video, else why it could not. */
	async function indexFromEmbed(reader: EmbedReader, videoId: string, mediaUrl: string, files: string[]) {
		try {
			const embedded = await reader.readMetadata(videoId, mediaUrl);
			if (embedded === null) return "no embedded metadata";
			await reader.runIndex(deps.database, embedded, files, subtitleSettings, mediaUrl);
		} catch (error) {
			console.log(`[scanner] ${mediaUrl}: ${error instanceof Error ? error.message : String(error)}`);
			return "unreadable embedded metadata";
		}
		if (readable(mediaUrl)) {
			try {
				await writeLibrary(deps.database, deps.storage, videoId, false);
			} catch (error) {
				return error instanceof Error ? error.message : String(error);
			}
		}
		return null;
	}

	/** _index_from_youtube: the video as YouTube describes it, for this archive path only, in one transaction. */
	async function indexFromYoutube(reader: EmbedReader, videoId: string, channelId: string, files: string[]) {
		const meta = await videoFromYoutube(deps, videoId);
		if (!meta || meta.id !== videoId || meta.channel_id !== channelId) {
			throw new EmbedError("Missing metadata for this archive path");
		}
		await deps.database.transaction(async (tx) => {
			const db = joined(tx, deps.database);
			const doc = await videoFromMetadata(deps, db, videoId, meta, reader.filePath, { archived: true });
			await indexVideo(db, toStored(doc));
			const tracks = await indexSidecars(deps, db, doc, files, { settings: subtitleSettings });
			if (tracks !== null) {
				doc.subtitles = tracks;
				await indexVideo(db, toStored(doc));
			}
			await reader.restoreArtwork(videoId, doc.channel.channel_id);
		});
	}

	/** _cleanup: a pending download of an indexed file is fulfilled; ignored rows stay. */
	async function cleanup(videoId: string) {
		const pending = await deps.database.rows(sql`SELECT 1 FROM download WHERE id = ${videoId} AND status = 'pending'`);
		if (pending.length > 0) await deleteDownload(deps.database, videoId);
	}

	/** _index_single: the reasons a file could not be indexed, none on success. */
	async function indexSingle(videoId: string, mediaUrl: string): Promise<string[]> {
		const reader = embedReader(deps, mediaFile(mediaDir, mediaUrl), mediaDir);
		if (indexed.get(videoId) === mediaUrl) {
			try {
				await repairExisting(reader, videoId);
				return [];
			} catch (error) {
				return [error instanceof Error ? error.message : String(error)];
			}
		}
		const channelId = mediaUrl.split("/")[1] as string;
		try {
			if (!readable(mediaUrl)) await validateImportDestination(mediaDir, channelId, videoId, mediaUrl);
		} catch {
			return ["invalid archive filename"];
		}
		if (indexed.has(videoId)) return ["video already indexed at another path"];
		if ((copies.get(videoId) ?? 0) > 1) return ["multiple archive paths for this video ID"];
		const files = [...(sidecars.get(mediaUrl) ?? [])].sort(compareStr);
		const reason = await indexFromEmbed(reader, videoId, mediaUrl, files);
		if (reason === null) {
			await cleanup(videoId);
			return [];
		}
		// yt-dlp names another source's videos by IDs of its own, and its catalog describes no file: only the
		// embedded block restores such a video.
		if (readable(mediaUrl) || catalogOf(videoId)) return [reason];
		try {
			await indexFromYoutube(reader, videoId, channelId, files);
		} catch (error) {
			return [reason, `not available on YouTube (${error instanceof Error ? error.message : String(error)})`];
		}
		await cleanup(videoId);
		await randSleep(deps);
		return [];
	}

	return {
		get toDelete() {
			return [...toDelete.values()];
		},
		get toIndex() {
			return [...toIndex.values()];
		},
		get failed() {
			return failed;
		},

		/** scan: compares the files with the index. */
		async scan(): Promise<void> {
			subtitleSettings = await deps.subtitleSettings();
			sidecars.clear();

			await progress(["Get all videos indexed."]);
			const rows = (
				await deps.database.rows(sql`SELECT id, media_url, metadata -> 'subtitles' AS tracks FROM video`)
			).map((row) => ({ id: String(row.id), url: String(row.media_url), tracks: row.tracks }));
			indexed = new Map(rows.map((row) => [row.id, row.url]));
			const downloaded = await getDownloaded(new Map(rows.map((row) => [row.url, row.id])));
			copies = new Map();
			for (const pair of downloaded.values()) copies.set(pair.id, (copies.get(pair.id) ?? 0) + 1);
			toDelete.clear();
			for (const [id, url] of indexed) if (!copies.has(id)) toDelete.set(key(id, url), { id, url });
			toIndex.clear();
			for (const [pairKey, pair] of downloaded) if (indexed.get(pair.id) !== pair.url) toIndex.set(pairKey, pair);
			await findMissingAssets(rows, downloaded);
		},

		/** apply: drops the rows of gone files, then indexes and repairs. */
		async apply(): Promise<void> {
			await this.delete();
			await this.index();
		},

		/** delete: a row with watch history stays, so a temporarily missing file erases no account's history. */
		async delete(): Promise<void> {
			if (toDelete.size === 0) {
				console.log("[scanner] nothing to delete");
				return;
			}
			await progress([`Check ${toDelete.size} missing videos for removal.`]);
			for (const { id, url } of toDelete.values()) {
				await deps.database.rows(sql`
					DELETE FROM video WHERE id = ${id} AND media_url = ${url}
						AND NOT EXISTS (SELECT 1 FROM video_watch WHERE video_watch.video_id = video.id)
				`);
			}
		},

		/** index: new files and repairs, in ID order; failures stop the run unless errors are ignored. */
		async index(): Promise<void> {
			if (toIndex.size === 0) {
				console.log("[scanner] nothing to index");
				return;
			}
			const sorted = [...toIndex.values()].sort((a, b) => compareStr(a.id, b.id) || compareStr(a.url, b.url));
			for (const [idx, { id, url }] of sorted.entries()) {
				await progress([`Index or repair video ${id}, ${idx + 1}/${sorted.length}`], {
					progress: (idx + 1) / sorted.length,
				});
				const reasons = await indexSingle(id, url);
				if (reasons.length === 0) continue;
				const reason = reasons.join("; ");
				if (!ignoreError) throw new RescanError(`${id}: ${reason}`);
				failed.push([url, reason]);
				const message = `[scanner] Failed to index ${url}: ${reason}`;
				console.log(message);
				await progress([message, "Continue..."], { level: "error" });
				await randSleep(deps);
			}
			const message = this.buildMessage();
			console.log(`[scanner] ${message}`);
			if (failed.length > 0) await progress(message.split("\n").slice(0, 50), { level: "error" });
		},

		/** build_message: the summary, with every file that could not be indexed. */
		buildMessage(): string {
			if (failed.length === 0) return "All files indexed.";
			return [
				`${countOf(failed.length, "file", "files")} could not be indexed, untouched.`,
				...failed.map(([path, reason]) => `${path}: ${reason}`),
			].join("\n");
		},
	};
}

/** The rescan_filesystem task: scan, apply, and the summary as its result. */
export async function rescanFilesystem(
	deps: MaintenanceDeps,
	ignoreError: boolean,
	task?: JobContext,
): Promise<string> {
	const scanner = createScanner(deps, { ignoreError, task });
	await scanner.scan();
	await scanner.apply();
	return scanner.buildMessage();
}
