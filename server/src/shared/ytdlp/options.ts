import { join, resolve } from "node:path";

// The downloads section of the application settings, as Django stores it in
// app_settings.sections (django:appsettings/src/config.py, DownloadsConfigType).
// features/settings owns reading it; the adapter only consumes it.
export type DownloadSettings = Readonly<{
	limit_speed: number | null;
	sleep_interval: number | null;
	format: string | null;
	format_sort: string | null;
	subtitle: string | null;
	subtitle_source: "user" | "auto" | null;
	subtitle_index: boolean;
	cookie_import: boolean;
	pot_provider_url: string | null;
	throttledratelimit: number | null;
	integrate_sponsorblock: boolean;
}>;

/** Django's CONFIG_DEFAULTS["downloads"]. */
export const DOWNLOAD_SETTINGS_DEFAULTS: DownloadSettings = {
	limit_speed: null,
	sleep_interval: 10,
	format: null,
	format_sort: null,
	subtitle: null,
	subtitle_source: null,
	subtitle_index: false,
	cookie_import: false,
	pot_provider_url: null,
	throttledratelimit: null,
	integrate_sponsorblock: false,
};

export type JsonValue = string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue };

/** yt-dlp's YoutubeDL params as JSON; only the adapter builds them. */
export type YtDlpParams = { [key: string]: JsonValue };

/** In-place nested merge, as common.src.helper.deep_merge. */
export function deepMerge(target: YtDlpParams, source: YtDlpParams): YtDlpParams {
	for (const [key, value] of Object.entries(source)) {
		const current = target[key];
		if (isObject(current) && isObject(value)) {
			deepMerge(current, value);
		} else {
			target[key] = structuredClone(value);
		}
	}
	return target;
}

function isObject(value: JsonValue | undefined): value is YtDlpParams {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** YtWrap.OBS_BASE: every request starts from these. */
export function baseParams(cacheDir: string): YtDlpParams {
	return {
		default_search: "ytsearch",
		quiet: true,
		socket_timeout: 10,
		extractor_retries: 3,
		retries: 10,
		cachedir: resolve(join(cacheDir, "ytdlp")),
		plugin_dirs: [],
	};
}

/** YtWrap._add_potoken_url: the bgutil provider is used only with a configured URL. */
export function potProviderParams(settings: DownloadSettings): YtDlpParams {
	const url = settings.pot_provider_url;
	return {
		extractor_args: { "youtubepot-bgutilhttp": url ? { base_url: [url] } : { disable: ["True"] } },
	};
}

/**
 * VideoDownloader._build_obs_basic and _build_obs_user plus YtWrap.download's
 * check_formats. Rates are stored in kB/s; yt-dlp expects bytes per second.
 */
export function downloadParams(
	settings: DownloadSettings,
	cacheDir: string,
	overrides: Readonly<{
		format?: string | null;
		formatSort?: readonly string[];
		outputName?: string;
		fresh?: boolean;
	}> = {},
): YtDlpParams {
	const params: YtDlpParams = {
		merge_output_format: "mp4",
		// A source whose IDs yt-dlp names otherwise gives the stored ID, which names the archived file.
		outtmpl: `${cacheDir}/download/${overrides.outputName ?? "%(id)s"}.mp4`,
		noprogress: true,
		continuedl: true,
		writethumbnail: false,
		noplaylist: true,
		color: "no_color",
	};
	if (settings.format) params.format = settings.format;
	if (settings.format_sort) params.format_sort = settings.format_sort.split(",").map((part) => part.trim());
	if (settings.limit_speed) params.ratelimit = settings.limit_speed * 1000;
	if (settings.throttledratelimit) params.throttledratelimit = settings.throttledratelimit * 1000;
	// A channel's download_format override wins (_set_overwrites).
	if (overrides.format) params.format = overrides.format;
	if (overrides.formatSort) params.format_sort = [...overrides.formatSort];
	// A fixed file name can hold bytes of another attempt, which yt-dlp would resume or keep as they are.
	if (overrides.fresh) {
		params.continuedl = false;
		params.overwrites = true;
	}
	params.check_formats = "selected";
	return params;
}

/**
 * An audiobook part: YouTube's AAC track (itag 140, else another M4A audio stream) as it is, never
 * re-encoded, to <directory>/<id>.m4a. The video settings' format and sort do not apply; the rate limits do.
 */
export function audioDownloadParams(settings: DownloadSettings, directory: string): YtDlpParams {
	const params: YtDlpParams = {
		format: "140/bestaudio[ext=m4a]",
		outtmpl: `${directory}/%(id)s.%(ext)s`,
		noprogress: true,
		continuedl: true,
		writethumbnail: false,
		noplaylist: true,
		color: "no_color",
		check_formats: "selected",
	};
	if (settings.limit_speed) params.ratelimit = settings.limit_speed * 1000;
	if (settings.throttledratelimit) params.throttledratelimit = settings.throttledratelimit * 1000;
	return params;
}
