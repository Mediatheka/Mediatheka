import { mkdir, stat as statPath } from "node:fs/promises";
import { isAbsolute, join, relative, resolve } from "node:path";
import { isChannelId, isVideoId } from "../sources/index.ts";

export const VIDEO_FOLDERS = ["channels", "series", "films"] as const;

export function videoFolder(kind: unknown) {
	if (kind === undefined || kind === "channel") return "channels";
	if (kind === "series" || kind === "films") return kind;
	throw new StorageKeyError("invalid channel kind");
}

export function newMediaUrl(owner: { channel_id: string; kind?: unknown }, videoId: string) {
	const folder = videoFolder(owner.kind);
	return `${folder}/${check("channel", owner.channel_id)}/${check("video", videoId)}.mp4`;
}

/** Resolve a stored path for reads, publication and removal. */
export function mediaFile(root: string, stored: string) {
	if (isAbsolute(stored)) throw new StorageKeyError("media path must be relative");
	return below(root, stored);
}

/** An identifier that cannot name a file of the layout; the message is Django's (common/views_base.py). */
export class StorageKeyError extends Error {
	override name = "StorageKeyError";
}

/** A cache folder that could not be created at startup. */
export class StorageError extends Error {
	override name = "StorageError";
}

// StaticAuthBaseView's patterns, matched in full. They admit no dot or slash, so no identifier leaves its folder.
// Channel and video IDs are their source's to judge; it admits only the dot after a source name (shared/sources).
const PATTERNS = {
	channel: { pattern: { test: isChannelId }, message: "invalid channel ID" },
	video: { pattern: { test: isVideoId }, message: "invalid video ID" },
	playlist: { pattern: /^(?:LL|WL|[A-Za-z0-9_-]{13,48})$/, message: "invalid playlist ID" },
	lang: { pattern: /^[A-Za-z0-9_-]{2,10}$/, message: "invalid subtitle lang" },
	art: { pattern: /^(?:banner|thumb|tvart)$/, message: "invalid channel art type" },
} as const;

export function validateMediaIds(channel: string, video: string, lang?: string) {
	check("channel", channel);
	check("video", video);
	if (lang !== undefined) check("lang", lang);
}

function check(kind: keyof typeof PATTERNS, value: string): string {
	const { pattern, message } = PATTERNS[kind];
	if (!pattern.test(value)) throw new StorageKeyError(message);
	return value;
}

/** startup.py's _make_folders: the cache folders every start creates. */
export const CACHE_FOLDERS = ["backup", "channels", "download", "import", "playlists", "videos", "ytdlp"] as const;

export type CacheItem =
	| { kind: "video-thumb"; videoId: string }
	| { kind: "channel-art"; channelId: string; artType: string }
	| { kind: "playlist-thumb"; playlistId: string };

export type Storage = {
	readonly mediaDir: string;
	readonly cacheDir: string;
	/** Artwork in the cache; throws StorageKeyError on an invalid identifier. */
	cachePath(item: CacheItem): string;
	/** The size of a regular file (symbolic links followed, as Path.is_file()), or null when there is none. */
	stat(path: string): Promise<{ size: number } | null>;
	/** Creates the cache folders; repeat-safe. Returns the folders. */
	ensureCacheFolders(): Promise<string[]>;
};

/** Joins below root and refuses any result outside it, a second guard behind the identifier patterns. */
function below(root: string, ...parts: string[]): string {
	const base = resolve(root);
	const path = resolve(base, ...parts);
	const inside = relative(base, path);
	if (inside === "" || inside.startsWith("..") || isAbsolute(inside)) {
		throw new StorageKeyError(`path escapes ${base}`);
	}
	return path;
}

export function createStorage(dirs: { mediaDir: string; cacheDir: string }): Storage {
	const { mediaDir, cacheDir } = dirs;
	return {
		mediaDir,
		cacheDir,
		cachePath(item) {
			switch (item.kind) {
				case "video-thumb": {
					const videoId = check("video", item.videoId);
					// ThumbManager.vid_thumb_path: one folder per lower-cased first character.
					return below(cacheDir, "videos", videoId.charAt(0).toLowerCase(), `${videoId}.jpg`);
				}
				case "channel-art": {
					check("channel", item.channelId);
					check("art", item.artType);
					return below(cacheDir, "channels", `${item.channelId}_${item.artType}.jpg`);
				}
				case "playlist-thumb":
					return below(cacheDir, "playlists", `${check("playlist", item.playlistId)}.jpg`);
			}
		},
		async stat(path) {
			try {
				const info = await statPath(path);
				return info.isFile() ? { size: info.size } : null;
			} catch {
				return null;
			}
		},
		async ensureCacheFolders() {
			const folders = CACHE_FOLDERS.map((folder) => join(cacheDir, folder));
			for (const folder of folders) {
				try {
					await mkdir(folder, { recursive: true });
				} catch (error) {
					throw new StorageError(`cache folder ${folder}: ${error instanceof Error ? error.message : String(error)}`);
				}
			}
			return folders;
		},
	};
}
