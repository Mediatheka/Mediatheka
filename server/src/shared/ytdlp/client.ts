import { z } from "zod";
import { formatBytes, formatRate } from "../lib/units.ts";
import { downloadTargetOf, isVideoId, youtube, ytdlpSessionOf } from "../sources/index.ts";
import { COOKIE_EMPTY, type Cookies, createCookies, EXPIRED_TITLE, type SessionFailure } from "./cookies.ts";
import {
	diagnosticReason,
	failure,
	INVALID_COOKIE_FILE,
	NO_PODCASTS_TAB,
	watchVideoId,
	YtDlpAbortError,
	type YtDlpFailure,
} from "./errors.ts";
import {
	audioDownloadParams,
	baseParams,
	type DownloadSettings,
	deepMerge,
	downloadParams,
	potProviderParams,
	type YtDlpParams,
} from "./options.ts";
import {
	type DriverProgress,
	type DriverResult,
	type DriverVersion,
	type PythonCommand,
	runDriver,
} from "./process.ts";
import { type CookieStore, getJson, KEYS } from "./state.ts";

// yt-dlp's wording for a channel tab that does not exist ("… a streams tab", "… a podcasts tab").
const NO_TAB = "This channel does not have a";

export type Logger = Pick<Console, "debug" | "info" | "warn">;

export type YtDlpConfig = Readonly<{
	/** The Python with yt-dlp and the bgutil PO token plugin, e.g. ["python"] in the image. */
	python: PythonCommand;
	/** APP_CACHE_DIR: yt-dlp's cache lives in ytdlp/, downloads land in download/. */
	cacheDir: string;
	/** The current downloads settings; read once per request, as Django reads AppConfig per YtWrap. */
	settings: () => Promise<DownloadSettings>;
	store: CookieStore;
	/** Directories searched before the bundled yt-dlp, from the APP_AUTO_UPDATE_YTDLP update. */
	sysPath?: readonly string[];
	/** The whole environment of the yt-dlp process (env.SUBPROCESS_ENV). */
	env?: Readonly<Record<string, string>>;
	sleep?: (ms: number) => Promise<void>;
	random?: () => number;
	now?: () => Date;
	log?: Logger;
}>;

export type Result<T> = { ok: true; value: T } | { ok: false; failure: YtDlpFailure };

const infoSchema = z.looseObject({ id: z.string(), _type: z.string().optional() });
export type Info = z.infer<typeof infoSchema>;

const entrySchema = z.looseObject({ id: z.string(), title: z.string().nullish(), url: z.string().nullish() });
const listingSchema = z.looseObject({ _type: z.literal("playlist"), id: z.string(), entries: z.array(entrySchema) });
export type Entry = z.infer<typeof entrySchema>;
export type Listing = z.infer<typeof listingSchema>;

export type Progress = Readonly<{
	videoId: string | null;
	title: string | null;
	status: string | null;
	/** 0 to 1 when yt-dlp knows the size. */
	fraction: number | null;
	/** The task line, "12.3% of 1.0 MB at 2.0 MB/s - time left: 00:01" in decimal SI units, or "processing". */
	message: string;
	raw: DriverProgress;
}>;

export type ExtractOptions = Readonly<{
	/** Default true: a watch URL inside a playlist resolves to the video. */
	noPlaylist?: boolean;
	playlistItems?: string;
	/** Without cookies, PO token settings and the cookie write-back, as Django's URL parser. */
	anonymous?: boolean;
}>;

export type ListOptions = Readonly<{
	/** yt-dlp's playlist_items, e.g. ":50:1" for the newest 50 or "::-1" for reverse order. */
	playlistItems?: string;
	playlistEnd?: number;
	anonymous?: boolean;
}>;

export type DownloadOptions = Readonly<{
	/** A channel's download_format override. */
	format?: string | null;
	/** The format sort instead of the settings' one. */
	formatSort?: readonly string[];
	/** The file name (without .mp4) instead of yt-dlp's ID: a stored video ID. */
	outputName?: string;
	/** Downloads anew, neither resuming a partial file nor keeping a finished one under the same name. */
	fresh?: boolean;
	onProgress?: (progress: Progress) => void;
	signal?: AbortSignal;
}>;

export type Version = Readonly<{
	version: string;
	channel: string | null;
	releaseGitHead: string | null;
	path: string;
}>;

type Jar = { kind: "settings" } | { kind: "none" } | { kind: "text"; text: string };
type Call = Readonly<{
	action: "extract" | "download" | "fetch_text";
	url: string;
	params: YtDlpParams;
	jar: Jar;
	/** A session probe: no cookie write-back, no warnings, no session check, no sleep (checking_session). */
	checking: boolean;
	signal?: AbortSignal;
	onProgress?: (progress: DriverProgress) => void;
}>;
type Outcome = Readonly<{ result: DriverResult; settings: DownloadSettings | null; jarText: string | null }>;

/** Log only IDs from the channel and playlist URLs we build, never arbitrary URLs or driver text. */
function metadataItem(url: string): string {
	const channel = /^https:\/\/www\.youtube\.com\/channel\/(UC[\w-]{22})(?:\/(?:videos|shorts|streams|podcasts))?$/.exec(
		url,
	);
	if (channel) return ` channel_id=${channel[1]}`;
	const playlist = /^https:\/\/www\.youtube\.com\/playlist\?list=([\w-]{1,128})$/.exec(url);
	return playlist ? ` playlist_id=${playlist[1]}` : "";
}

export type YtDlp = ReturnType<typeof createYtDlp>;

/** The only caller of yt-dlp. Every request runs yt-dlp in its own Python process. */
export function createYtDlp(config: YtDlpConfig) {
	const log = config.log ?? console;
	const sleep = config.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
	const random = config.random ?? Math.random;
	const sysPath = config.sysPath ?? [];

	const cookies: Cookies = createCookies({
		store: config.store,
		settings: config.settings,
		log,
		now: config.now,
		probe: async (jarText) => {
			const { result } = await call({
				action: "extract",
				url: LIKED_PLAYLIST,
				params: { skip_download: true, extract_flat: true },
				jar: jarText === null ? { kind: "settings" } : { kind: "text", text: jarText },
				checking: true,
			});
			const settled = await settle(result, LIKED_PLAYLIST, { checking: true, settings: null });
			return {
				signedIn: settled.ok && isRecord(settled.value) && settled.value._type === "playlist",
				error: settled.ok ? null : settled.failure.message,
				jar: result.cookie,
			};
		},
	});

	async function call(request: Call): Promise<Outcome> {
		const params = deepMerge(baseParams(config.cacheDir), request.params);
		let settings: DownloadSettings | null = null;
		let jarText: string | null = null;
		if (request.jar.kind !== "none") {
			settings = await config.settings();
			deepMerge(params, potProviderParams(settings));
			jarText =
				request.jar.kind === "text"
					? request.jar.text
					: ((await config.store.transaction((tx) =>
							tx.get(settings?.cookie_import ? KEYS.cookie : KEYS.cookieTemp),
						)) ?? COOKIE_EMPTY);
		}
		const result = (await runDriver(
			config.python,
			{ action: request.action, url: request.url, params, cookie: jarText, sys_path: sysPath },
			{
				env: config.env,
				signal: request.signal,
				onProgress: request.onProgress,
				onLog: (entry) => {
					// A channel without the asked tab is an ordinary answer (settle's no_tab), not a failure to report.
					if (entry.message.includes(NO_TAB)) return;
					const reason = diagnosticReason(entry.message);
					if (entry.level === "error") log.warn(`yt-dlp failure: reason=${reason}`);
					else log.warn(`yt-dlp warning: reason=${reason}`);
				},
			},
		)) as DriverResult;
		return { result, settings, jarText };
	}

	/** Django's error handling of YtWrap.extract and YtWrap.download, in its order. */
	async function settle(
		result: DriverResult,
		url: string,
		context: { checking: boolean; settings: DownloadSettings | null; download?: boolean },
	): Promise<Result<unknown>> {
		if (result.ok) return { ok: true, value: result.info ?? result.text };
		const message = result.error;
		if (result.error_type === "invalid_cookie") {
			log.warn("yt-dlp cookie file is invalid");
			return { ok: false, failure: { kind: "other", reason: "invalid_cookie", message: INVALID_COOKIE_FILE } };
		}
		if (result.error_type === "request") {
			log.warn(`yt-dlp text fetch failed: reason=${diagnosticReason(message)}`);
			return { ok: false, failure: failure(message) };
		}
		if (result.error_type === "download" && !context.download && message.includes(NO_TAB)) {
			const podcasts = message.trim().endsWith(NO_PODCASTS_TAB);
			return { ok: false, failure: { kind: "other", reason: "no_tab", message: podcasts ? NO_PODCASTS_TAB : "" } };
		}
		const stage = context.download ? "download" : result.error_type === "extractor" ? "extraction" : "metadata fetch";
		const item = stage === "metadata fetch" ? metadataItem(url) : "";
		log.warn(`yt-dlp ${stage} failed: reason=${diagnosticReason(message)}${item}`);
		await checkSessionFailure(message, context);
		if (result.error_type === "download") {
			if (message.includes("Temporary failure in name resolution")) throw new YtDlpAbortError("network");
			if (message.includes("not a bot")) {
				log.warn(`YouTube bot detection, abort! video_id=${watchVideoId(url)}`);
				if (!context.checking && context.settings) await randomSleep(context.settings);
				throw new YtDlpAbortError("bot");
			}
		}
		return { ok: false, failure: failure(message) };
	}

	async function checkSessionFailure(
		message: string,
		context: { checking: boolean; settings: DownloadSettings | null },
	): Promise<void> {
		if (context.checking || !context.settings?.cookie_import) return;
		const reason = diagnosticReason(message);
		if (reason !== "auth" && reason !== "bot") return;
		try {
			await cookies.checkFailure(reason as SessionFailure);
		} catch {
			// Diagnostics must preserve the original job error.
			log.warn("YouTube account check unavailable");
		}
	}

	/** _validate_cookie: store the jar yt-dlp saved, unless a newer cookie was stored meanwhile. */
	async function writeBack(outcome: Outcome, checking: boolean): Promise<void> {
		const { result, settings, jarText } = outcome;
		if (checking || !settings || jarText === null || !result.cookie) return;
		const key = settings.cookie_import ? KEYS.cookie : KEYS.cookieTemp;
		const expires = settings.cookie_import ? null : 60 * 30;
		const next = result.cookie;
		await config.store.transaction(async (tx) => {
			const stored = await tx.getForUpdate(key);
			if (jarText !== (stored || COOKIE_EMPTY)) return;
			if (stored !== next) {
				log.debug("Refreshed stored cookie");
				await tx.set(key, next, expires);
			}
		});
	}

	/** _clear_block: a working video request ends the bot-check warning early. */
	async function clearBlock(checking: boolean): Promise<void> {
		if (checking) return;
		await config.store.transaction(async (tx) => {
			const warning = await getJson(tx, KEYS.warning);
			if (Object.keys(warning).length > 0 && warning.title !== EXPIRED_TITLE) await tx.delete(KEYS.warning);
		});
	}

	async function randomSleep(settings: DownloadSettings): Promise<void> {
		const interval = settings.sleep_interval;
		if (!interval) return;
		const low = Math.trunc(interval * 0.5);
		const high = Math.trunc(interval * 1.5);
		await sleep((low + Math.floor(random() * (high - low))) * 1000);
	}

	/** YtWrap.download with the given params: cookies, write-back and the bot-check handling of a video request. */
	async function runDownload(
		videoId: string,
		params: YtDlpParams,
		options: Omit<DownloadOptions, "format">,
	): Promise<Result<Info>> {
		const onProgress = options.onProgress;
		// Another source's video is fetched without YouTube's cookies and PO token, and touches none of its state.
		// What is no stored video ID (a URL) goes to yt-dlp as it is, as before sources had targets of their own.
		const stored = isVideoId(videoId);
		const session = !stored || ytdlpSessionOf(videoId);
		const outcome = await call({
			action: "download",
			url: stored ? downloadTargetOf(videoId) : videoId,
			params,
			jar: session ? { kind: "settings" } : { kind: "none" },
			checking: false,
			signal: options.signal,
			onProgress: onProgress && ((raw) => onProgress(progress(raw))),
		});
		const settled = await settle(outcome.result, videoId, {
			checking: false,
			settings: outcome.settings,
			download: true,
		});
		if (!settled.ok) {
			const requests = outcome.result.ok ? undefined : outcome.result.stream_requests;
			if (!requests?.length) return settled;
			const streams = requests.map((request) => ({
				kind: request.kind,
				formatId: request.format_id,
				ok: request.ok,
				status: request.status,
			}));
			return { ok: false, failure: { ...settled.failure, streams } };
		}
		if (session) {
			await writeBack(outcome, false);
			await clearBlock(false);
		}
		const parsed = infoSchema.safeParse(settled.value);
		if (!parsed.success)
			return { ok: false, failure: { kind: "other", reason: "incomplete", message: "Missing download metadata" } };
		return { ok: true, value: parsed.data };
	}

	async function extract(url: string, params: YtDlpParams, anonymous: boolean): Promise<Result<unknown>> {
		const request: Call = {
			action: "extract",
			url,
			params,
			jar: anonymous ? { kind: "none" } : { kind: "settings" },
			checking: false,
		};
		const outcome = await call(request);
		const settled = await settle(outcome.result, url, { checking: false, settings: outcome.settings });
		if (!settled.ok) return settled;
		await writeBack(outcome, false);
		// A listing can succeed while video requests are still challenged.
		if (isRecord(settled.value) && (settled.value._type === undefined || settled.value._type === "video")) {
			await clearBlock(false);
		}
		return settled;
	}

	return {
		/** Metadata of one video, channel or playlist page, without downloading media. */
		async extractInfo(url: string, options: ExtractOptions = {}): Promise<Result<Info>> {
			const params: YtDlpParams = { skip_download: true };
			if (options.noPlaylist ?? true) params.noplaylist = true;
			if (options.playlistItems !== undefined) params.playlist_items = options.playlistItems;
			return typed(await extract(url, params, options.anonymous ?? false), infoSchema);
		},

		/** A flat channel tab or playlist: its entries without per-video requests. */
		async listEntries(url: string, options: ListOptions = {}): Promise<Result<Listing>> {
			const params: YtDlpParams = { skip_download: true, extract_flat: true };
			if (options.playlistItems !== undefined) params.playlist_items = options.playlistItems;
			if (options.playlistEnd !== undefined) params.playlistend = options.playlistEnd;
			return typed(await extract(url, params, options.anonymous ?? false), listingSchema);
		},

		/**
		 * Downloads one video to <cacheDir>/download/<id>.mp4 with the settings' format,
		 * sort and rate limits, and returns the metadata of that extraction.
		 */
		async download(videoId: string, options: DownloadOptions = {}): Promise<Result<Info>> {
			const settings = await config.settings();
			if (options.outputName !== undefined && !isVideoId(options.outputName)) {
				throw new TypeError("a download is named after a stored video ID");
			}
			const overrides = {
				format: options.format,
				...(options.formatSort ? { formatSort: options.formatSort } : {}),
				...(options.outputName ? { outputName: options.outputName } : {}),
				...(options.fresh ? { fresh: true } : {}),
			};
			return runDownload(videoId, downloadParams(settings, config.cacheDir, overrides), options);
		},

		/**
		 * Downloads the audio of one video for an audiobook to <directory>/<id>.m4a without re-encoding; a partial
		 * file there resumes. Returns the metadata of that extraction (chapters, thumbnails, title, duration).
		 */
		async downloadAudio(
			videoId: string,
			directory: string,
			options: Omit<DownloadOptions, "format"> = {},
		): Promise<Result<Info>> {
			return runDownload(videoId, audioDownloadParams(await config.settings(), directory), options);
		},

		/** A URL as UTF-8 text through yt-dlp's networking and cookies (subtitles); anonymous without the cookies. */
		async fetchText(url: string, { anonymous = false }: { anonymous?: boolean } = {}): Promise<Result<string>> {
			const jar: Jar = anonymous ? { kind: "none" } : { kind: "settings" };
			const outcome = await call({ action: "fetch_text", url, params: {}, jar, checking: false });
			const settled = await settle(outcome.result, url, { checking: false, settings: outcome.settings });
			if (!settled.ok) return settled;
			if (!anonymous) await writeBack(outcome, false);
			return { ok: true, value: String(settled.value) };
		},

		/** The yt-dlp in use: the updated one when APP_AUTO_UPDATE_YTDLP succeeded, else the bundled one. */
		async version(): Promise<Version> {
			const reply = (await runDriver(
				config.python,
				{ action: "version", sys_path: sysPath },
				{ env: config.env },
			)) as DriverVersion;
			return {
				version: reply.version,
				channel: reply.channel,
				releaseGitHead: reply.release_git_head,
				path: reply.path,
			};
		},

		cookies,
	};
}

export const LIKED_PLAYLIST = youtube.playlistUrl("LL");

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function typed<T>(result: Result<unknown>, schema: z.ZodType<T>): Result<T> {
	if (!result.ok) return result;
	const parsed = schema.safeParse(result.value);
	if (parsed.success) return { ok: true, value: parsed.data };
	return {
		ok: false,
		failure: { kind: "other", reason: "incomplete", message: "yt-dlp returned an incomplete result" },
	};
}

/**
 * The task line of VideoDownloader._progress_hook. Sizes and the rate come from yt-dlp's byte counts, not its binary
 * MiB strings; an estimated size reads "~", one yt-dlp does not know "N/A", as in yt-dlp's own line.
 */
export function progress(raw: DriverProgress): Progress {
	let fraction: number | null = null;
	let message = "processing";
	const percent = raw._percent_str;
	if (percent !== null && raw._eta_str !== null) {
		const size =
			raw.total_bytes != null
				? formatBytes(raw.total_bytes)
				: raw.total_bytes_estimate != null
					? `~${formatBytes(raw.total_bytes_estimate)}`
					: "N/A";
		const speed = raw.speed != null ? formatRate(raw.speed) : "N/A";
		const value = Number.parseFloat(percent.trim().replace(/%$/, ""));
		fraction = Number.isFinite(value) ? value / 100 : null;
		message = `${percent.trim()} of ${size} at ${speed} - time left: ${raw._eta_str.trim()}`;
	}
	return { videoId: raw.id, title: raw.title, status: raw.status, fraction, message, raw };
}
