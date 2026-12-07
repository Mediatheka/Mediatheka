import { mkdir, mkdtemp, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { type ImageTools, rgbJpeg, videoThumbJpeg } from "../../shared/media-tools/image.ts";
import type { Storage } from "../../shared/storage/index.ts";

// backend/download/src/thumbnails.py ThumbManager for videos and channels: fetch, convert with ffmpeg (video
// thumbnails cropped to 16:9), store as JPEG in the cache, with the placeholder artwork as fallback.

export type Fetch = (url: string, init: { signal: AbortSignal }) => Promise<Response>;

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

	/** _fetch_image: three tries with 1, 2 and 9 seconds between them; a 404 or undecodable answer ends it. */
	async function fetchImage(url: string | null | undefined): Promise<Uint8Array | null> {
		if (!url) return null;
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
			const raw = await fetchImage(url);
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
		 * fetched; missing art gets the placeholder.
		 */
		async channelArt(
			channelId: string,
			urls: { thumb?: string | null; banner?: string | null; tvart?: string | null },
		): Promise<void> {
			for (const artType of ["thumb", "banner", "tvart"] as const) {
				const target = deps.storage.cachePath({ kind: "channel-art", channelId, artType });
				const exists = Boolean(await stat(target).catch(() => null));
				let raw = await fetchImage(urls[artType]);
				if (raw && !(await rgbJpeg(raw, deps.tools).catch(() => null))) raw = null;
				if (!raw && !exists) raw = await placeholder(join(deps.appDir, CHANNEL_PLACEHOLDERS[artType]));
				const jpeg = raw && (await rgbJpeg(raw, deps.tools).catch(() => null));
				if (jpeg) await store(target, jpeg);
			}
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
