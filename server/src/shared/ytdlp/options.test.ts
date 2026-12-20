import { describe, expect, it } from "vitest";
import {
	audioDownloadParams,
	baseParams,
	DOWNLOAD_SETTINGS_DEFAULTS,
	deepMerge,
	downloadParams,
	potProviderParams,
} from "./options.ts";

const settings = (values: Partial<typeof DOWNLOAD_SETTINGS_DEFAULTS> = {}) => ({
	...DOWNLOAD_SETTINGS_DEFAULTS,
	...values,
});

describe("downloadParams", () => {
	it("starts from Django's download options", () => {
		expect(downloadParams(settings(), "/cache")).toEqual({
			merge_output_format: "mp4",
			outtmpl: "/cache/download/%(id)s.mp4",
			noprogress: true,
			continuedl: true,
			writethumbnail: false,
			noplaylist: true,
			color: "no_color",
			check_formats: "selected",
		});
	});

	// test_rate_limits.py: rates are stored in kB/s, yt-dlp expects bytes per second.
	it("uses SI units for rates", () => {
		const params = downloadParams(settings({ limit_speed: 2500, throttledratelimit: 100 }), "/cache");
		expect(params.ratelimit).toBe(2_500_000);
		expect(params.throttledratelimit).toBe(100_000);
	});

	it("omits unset rates", () => {
		const params = downloadParams(settings({ limit_speed: 0 }), "/cache");
		expect(params).not.toHaveProperty("ratelimit");
		expect(params).not.toHaveProperty("throttledratelimit");
	});

	it("passes the format unchanged and splits the sort order", () => {
		const format = "bv+(ba[abr<=80]/ba)/b";
		const params = downloadParams(settings({ format, format_sort: "res:1080, codec:avc1 ,size" }), "/cache");
		expect(params.format).toBe(format);
		expect(params.format_sort).toEqual(["res:1080", "codec:avc1", "size"]);
	});

	it("lets a channel's download format win", () => {
		expect(downloadParams(settings({ format: "b" }), "/cache", { format: "worst" }).format).toBe("worst");
		expect(downloadParams(settings({ format: "b" }), "/cache", { format: null }).format).toBe("b");
	});

	it("downloads a stored ID's file anew, neither resuming nor keeping one under its fixed name", () => {
		const fresh = downloadParams(settings(), "/cache", { outputName: "ard.abc", fresh: true });
		expect([fresh.outtmpl, fresh.continuedl, fresh.overwrites]).toEqual(["/cache/download/ard.abc.mp4", false, true]);
		// yt-dlp's own names resume a partial download as before.
		const named = downloadParams(settings(), "/cache");
		expect([named.continuedl, Object.hasOwn(named, "overwrites")]).toEqual([true, false]);
	});
});

describe("audioDownloadParams", () => {
	it("takes YouTube's AAC track as it is, into the given folder, with the rate limits", () => {
		expect(audioDownloadParams(settings({ limit_speed: 100 }), "/audiobooks/.youtube-archivar/abc")).toEqual({
			format: "140/bestaudio[ext=m4a]",
			outtmpl: "/audiobooks/.youtube-archivar/abc/%(id)s.%(ext)s",
			noprogress: true,
			continuedl: true,
			writethumbnail: false,
			noplaylist: true,
			color: "no_color",
			check_formats: "selected",
			ratelimit: 100_000,
		});
	});
});

describe("potProviderParams", () => {
	it("points the bgutil provider at the configured URL", () => {
		expect(potProviderParams(settings({ pot_provider_url: "http://pot.example.com:4416" }))).toEqual({
			extractor_args: { "youtubepot-bgutilhttp": { base_url: ["http://pot.example.com:4416"] } },
		});
	});

	it("disables the provider without a URL", () => {
		expect(potProviderParams(settings())).toEqual({
			extractor_args: { "youtubepot-bgutilhttp": { disable: ["True"] } },
		});
	});
});

describe("baseParams", () => {
	it("keeps yt-dlp's cache under the cache directory and merges nested options", () => {
		const params = deepMerge(baseParams("/cache"), { extractor_args: { youtube: { lang: ["en"] } } });
		deepMerge(params, potProviderParams(settings()));
		expect(params).toMatchObject({
			default_search: "ytsearch",
			quiet: true,
			socket_timeout: 10,
			extractor_retries: 3,
			retries: 10,
			cachedir: "/cache/ytdlp",
			plugin_dirs: [],
			extractor_args: { youtube: { lang: ["en"] }, "youtubepot-bgutilhttp": { disable: ["True"] } },
		});
	});
});
