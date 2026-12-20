import { mkdir, mkdtemp, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fetchPinned, PinnedFetchError } from "../../shared/lib/pinned-fetch.ts";
import {
	type ImageTools,
	imageInfo,
	playlistThumbJpeg,
	rgbJpeg,
	videoThumbJpeg,
} from "../../shared/media-tools/image.ts";
import { artworkOriginsOf } from "../../shared/sources/index.ts";
import type { Storage } from "../../shared/storage/index.ts";

// django:download/src/thumbnails.py ThumbManager for videos, channels and playlists: fetch, convert with ffmpeg
// (video thumbnails cropped to 16:9, playlist art also resized), store as JPEG in the cache, with the placeholder
// artwork as fallback.

export type Fetch = (url: string, init: RequestInit & { signal: AbortSignal }) => Promise<Response>;

// Artwork of a source that names its origins is read from them only, and only up to this size.
const MAX_PINNED_ART_BYTES = 20 * 1024 * 1024;

export type ThumbDeps = Readonly<{
	storage: Storage;
	/** APP_APP_DIR: static/img/default-video-thumb.jpg is the placeholder. */
	appDir: string;
	tools: ImageTools;
	fetch?: Fetch;
	sleep?: (ms: number) => Promise<void>;
}>;

export type VideoThumbs = ReturnType<typeof videoThumbs>;

export function videoThumbs(deps: ThumbDeps) {
	const fetchImpl: Fetch = deps.fetch ?? ((url, init) => fetch(url, init));
	const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
	const placeholderPath = join(deps.appDir, "static/img/default-video-thumb.jpg");
	let renderedPlaceholder: Promise<Uint8Array | null> | undefined;

	/** Artwork of an ID whose source limits its origins: nothing elsewhere is fetched, no redirect leaves them. */
	async function fetchPinnedImage(url: string, origins: readonly string[]): Promise<Uint8Array | null> {
		for (let attempt = 0; attempt < 3; attempt += 1) {
			try {
				const found = await fetchPinned(fetchImpl, url, {
					origins,
					maxBytes: MAX_PINNED_ART_BYTES,
					timeoutMs: 5000,
				});
				if (found.body) return found.body;
				if (found.status === 404) return null;
			} catch (error) {
				if (!(error instanceof PinnedFetchError)) throw error;
				if (error.reason !== "timeout" && error.reason !== "network") {
					console.info(`refused thumbnail ${url}: ${error.message}`);
					return null;
				}
				console.info(`retry thumbnail download ${url}`);
				await sleep((attempt + 1) ** attempt * 1000);
			}
		}
		return null;
	}

	/** _fetch_image: three tries with 1, 2 and 9 seconds between them; a 404 or undecodable answer ends it. */
	async function fetchImage(url: string | null | undefined, ownerId?: string): Promise<Uint8Array | null> {
		if (!url) return null;
		const origins = ownerId === undefined ? null : artworkOriginsOf(ownerId);
		if (origins) return fetchPinnedImage(url, origins);
		for (let attempt = 0; attempt < 3; attempt += 1) {
			try {
				const response = await fetchImpl(url, { signal: AbortSignal.timeout(5000) });
				if (response.ok) return new Uint8Array(await response.arrayBuffer());
				if (response.status === 404) return null;
			} catch {
				console.info(`retry thumbnail download ${url}`);
				await sleep((attempt + 1) ** attempt * 1000);
			}
		}
		return null;
	}

	async function placeholder(path = placeholderPath): Promise<Uint8Array | null> {
		try {
			return new Uint8Array(await readFile(path));
		} catch {
			return null;
		}
	}

	/** Replaces target with bytes in one rename, so readers never see a partial image. */
	async function store(target: string, bytes: Uint8Array): Promise<void> {
		const folder = dirname(target);
		await mkdir(folder, { recursive: true });
		const staging = await mkdtemp(join(folder, "tmp"));
		try {
			const staged = join(staging, "art.jpg");
			await writeFile(staged, bytes);
			await rename(staged, target);
		} finally {
			await rm(staging, { recursive: true, force: true });
		}
	}

	const CHANNEL_PLACEHOLDERS = {
		thumb: "static/img/default-channel-icon.jpg",
		banner: "static/img/default-channel-banner.jpg",
		tvart: "static/img/default-channel-art.jpg",
	} as const;

	return {
		path: (videoId: string) => deps.storage.cachePath({ kind: "video-thumb", videoId }),

		/**
		 * download_video_thumb: keeps serving the old thumbnail until the new JPEG is complete. Without an image
		 * the placeholder is stored, unless useFallback is false; then nothing changes.
		 */
		async download(
			videoId: string,
			url: string | null | undefined,
			{ skipExisting = false, useFallback = true }: { skipExisting?: boolean; useFallback?: boolean } = {},
		): Promise<void> {
			const target = deps.storage.cachePath({ kind: "video-thumb", videoId });
			if (skipExisting && (await stat(target).catch(() => null))) return;
			let jpeg: Uint8Array | null = null;
			const raw = await fetchImage(url, videoId);
			if (raw) {
				try {
					jpeg = await videoThumbJpeg(raw, deps.tools);
				} catch {
					jpeg = null;
				}
				if (!jpeg) console.info(`failed to open thumbnail: ${url}`);
			}
			if (!jpeg && useFallback) {
				console.info(`${videoId}: failed to extract thumbnail, use fallback`);
				const fallback = await placeholder();
				jpeg = fallback && (await videoThumbJpeg(fallback, deps.tools));
			}
			if (!jpeg) return;
			await store(target, jpeg);
		},

		/**
		 * download_channel_art: thumb, banner and TV art as RGB JPEG. Existing art stays when nothing new could be
		 * fetched; missing art gets the placeholder. With skipExisting art that exists is not fetched again.
		 */
		async channelArt(
			channelId: string,
			urls: { thumb?: string | null; banner?: string | null; tvart?: string | null },
			{ skipExisting = false }: { skipExisting?: boolean } = {},
		): Promise<void> {
			for (const artType of ["thumb", "banner", "tvart"] as const) {
				const target = deps.storage.cachePath({ kind: "channel-art", channelId, artType });
				const exists = Boolean(await stat(target).catch(() => null));
				if (skipExisting && exists) continue;
				let raw = await fetchImage(urls[artType], channelId);
				if (raw && !(await rgbJpeg(raw, deps.tools).catch(() => null))) raw = null;
				if (!raw && !exists) raw = await placeholder(join(deps.appDir, CHANNEL_PLACEHOLDERS[artType]));
				const jpeg = raw && (await rgbJpeg(raw, deps.tools).catch(() => null));
				if (jpeg) await store(target, jpeg);
			}
		},

		/**
		 * download_playlist_thumb, the PlaylistArt of features/playlists: an http URL (or false) is fetched, falling
		 * back to the placeholder only while no art exists; any other source is a video thumbnail in the cache.
		 */
		async playlistArt(playlistId: string, source: string | false): Promise<void> {
			const target = deps.storage.cachePath({ kind: "playlist-thumb", playlistId });
			let raw: Uint8Array | null;
			if (typeof source !== "string" || source.startsWith("http")) {
				const exists = Boolean(await stat(target).catch(() => null));
				raw = await fetchImage(source || null);
				if (raw && !(await imageInfo(raw, deps.tools))) {
					console.info(`failed to open thumbnail: ${source}`);
					raw = null;
				}
				if (!raw && !exists) {
					console.info(`${playlistId}: failed to extract thumbnail, use fallback`);
					raw = await placeholder(join(deps.appDir, "static/img/default-playlist-thumb.jpg"));
				}
			} else {
				const cache = resolve(deps.storage.cacheDir);
				const path = resolve(cache, source);
				const inside = relative(cache, path);
				if (inside === "" || inside.startsWith("..") || isAbsolute(inside))
					throw new Error(`not a cache path: ${source}`);
				// Image.open of a missing cache file raises; the caller sees the failure as in Django.
				raw = new Uint8Array(await readFile(path));
			}
			if (!raw) return;
			const jpeg = await playlistThumbJpeg(raw, deps.tools);
			if (!jpeg) throw new Error(`cannot identify image file ${String(source)}`);
			await store(target, jpeg);
		},

		/** is_video_placeholder: the default artwork or the cache's rendering of it. */
		async isPlaceholder(artwork: Uint8Array): Promise<boolean> {
			const original = await placeholder();
			if (!original) return false;
			if (Buffer.from(artwork).equals(Buffer.from(original))) return true;
			renderedPlaceholder ??= videoThumbJpeg(original, deps.tools).catch(() => null);
			const rendered = await renderedPlaceholder;
			return rendered !== null && Buffer.from(artwork).equals(Buffer.from(rendered));
		},
	};
}
