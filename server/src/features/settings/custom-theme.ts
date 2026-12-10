const ORIGIN = "https://tweakcn.com";
const MAX_BYTES = 128 * 1024;
const TIMEOUT_MS = 5_000;

const COLORS = [
	"background",
	"foreground",
	"card",
	"card-foreground",
	"popover",
	"popover-foreground",
	"primary",
	"primary-foreground",
	"secondary",
	"secondary-foreground",
	"muted",
	"muted-foreground",
	"accent",
	"accent-foreground",
	"destructive",
	"destructive-foreground",
	"border",
	"input",
	"ring",
	"chart-1",
	"chart-2",
	"chart-3",
	"chart-4",
	"chart-5",
	"sidebar",
	"sidebar-foreground",
	"sidebar-primary",
	"sidebar-primary-foreground",
	"sidebar-accent",
	"sidebar-accent-foreground",
	"sidebar-border",
	"sidebar-ring",
	"shadow-color",
];
const LENGTHS = [
	"radius",
	"letter-spacing",
	"shadow-blur",
	"shadow-spread",
	"shadow-offset-x",
	"shadow-offset-y",
	"spacing",
	"tracking-normal",
];
const FONTS = ["font-sans", "font-serif", "font-mono"];
const SHADOWS = ["shadow-2xs", "shadow-xs", "shadow-sm", "shadow", "shadow-md", "shadow-lg", "shadow-xl", "shadow-2xl"];

const NUMBER = /[+-]?(?:[0-9]+(?:\.[0-9]+)?|\.[0-9]+)/.source;
const LENGTH = new RegExp(`^(?:[+-]?0|${NUMBER}(?:px|rem|em|%))$`, "i");
const OPACITY = /^(?:0(?:\.[0-9]+)?|1(?:\.0+)?|\.[0-9]+)$/;
const COMPONENT = `${NUMBER}%?`;
const PERCENT = `${NUMBER}%`;
const ANGLE = `${NUMBER}(?:deg|grad|rad|turn)?`;
const TRIPLE = `${COMPONENT} +${COMPONENT} +${COMPONENT}`;
const MODERN_COLOR = new RegExp(
	`^(?:(?:oklab|lab|rgba?)\\( *${TRIPLE}` +
		`|(?:oklch|lch)\\( *${COMPONENT} +${COMPONENT} +${ANGLE}` +
		`|(?:hsla?|hwb)\\( *${ANGLE} +${PERCENT} +${PERCENT}` +
		`|color\\( *(?:srgb|display-p3) +${TRIPLE})(?: */ *${COMPONENT})? *\\)$`,
	"i",
);
const LEGACY_COLOR = new RegExp(
	`^(?:rgba?\\( *(?:${NUMBER} *, *${NUMBER} *, *${NUMBER}|${PERCENT} *, *${PERCENT} *, *${PERCENT})` +
		`|hsla?\\( *${ANGLE} *, *${PERCENT} *, *${PERCENT})(?: *, *${COMPONENT})? *\\)$`,
	"i",
);
const FONT_NAME = /(?:[a-z][a-z0-9 -]*|"[a-z0-9][a-z0-9 _.-]*"|'[a-z0-9][a-z0-9 _.-]*')/i;
const FONT_LIST = new RegExp(`^${FONT_NAME.source}(?: *, *${FONT_NAME.source})*$`, "i");
const CSS_CHARACTERS = /^[a-z0-9 .,%#()/+'"-]+$/i;

type Variables = Record<string, string>;
export type CustomTheme = { url: string; name: string; light: Variables; dark: Variables };

export class CustomThemeError extends Error {}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function themeId(url: string): string {
	const match =
		url.length <= 2048 && /^https:\/\/tweakcn\.com\/themes\/([a-z0-9_-]{1,80})\/?(?:[?#][^\s]*)?$/.exec(url);
	if (!match || match[0] !== url || !match[1])
		throw new CustomThemeError("Enter a tweakcn theme URL starting with https://tweakcn.com/themes/.");
	return match[1];
}

function color(value: string): boolean {
	return (
		/^(?:#(?:[\da-f]{3}|[\da-f]{4}|[\da-f]{6}|[\da-f]{8})|transparent|black|white)$/i.test(value) ||
		MODERN_COLOR.test(value) ||
		LEGACY_COLOR.test(value)
	);
}

function shadow(value: string): boolean {
	if (value === "none") return true;
	// A colour function may itself contain commas or spaces.
	const layers = value.split(/,(?![^()]*\))/);
	return layers.every((layer) => {
		const parts = layer.trim().match(/[a-z][a-z0-9-]*\([^()]*\)|[^ ]+/gi) ?? [];
		const lengths = parts.filter((part) => LENGTH.test(part));
		return (
			lengths.length >= 2 &&
			lengths.length <= 4 &&
			parts.filter(color).length <= 1 &&
			parts.filter((part) => part === "inset").length <= 1 &&
			parts.every((part) => LENGTH.test(part) || color(part) || part === "inset")
		);
	});
}

function variables(source: unknown): Variables {
	const result: Variables = {};
	if (!isRecord(source)) return result;
	for (const [key, raw] of Object.entries(source)) {
		if (typeof raw !== "string" || raw.length > 512 || !CSS_CHARACTERS.test(raw) || /[\r\n]/.test(raw)) continue;
		const value = raw.trim();
		if (COLORS.includes(key) && color(value)) result[key] = value;
		if (LENGTHS.includes(key) && LENGTH.test(value)) {
			const mapped = key === "spacing" || key === "tracking-normal" ? `theme-${key}` : key;
			result[mapped] = value;
		}
		if (key === "shadow-opacity" && OPACITY.test(value)) result[key] = value;
		if (FONTS.includes(key) && FONT_LIST.test(value)) result[`theme-${key}`] = value;
		if (SHADOWS.includes(key) && shadow(value)) result[`theme-${key}`] = value;
	}
	return result;
}

function registryTheme(document: unknown, id: string): CustomTheme {
	if (
		!isRecord(document) ||
		typeof document.name !== "string" ||
		!document.name.trim() ||
		document.name.length > 200 ||
		!isRecord(document.cssVars)
	)
		throw new CustomThemeError("tweakcn returned an invalid theme document.");
	const { cssVars } = document;
	const common = variables(cssVars.theme);
	const light = { ...common, ...variables(cssVars.light) };
	const dark = { ...common, ...variables(cssVars.dark) };
	if (!COLORS.some((key) => key in light || key in dark))
		throw new CustomThemeError("This tweakcn theme contains no usable colours.");
	return { url: `${ORIGIN}/themes/${id}`, name: document.name.trim(), light, dark };
}

async function readRegistry(response: Response): Promise<unknown> {
	const mediaType = response.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase();
	const body = response.body;
	if (response.status === 404) throw new CustomThemeError("Theme not found on tweakcn.");
	if (!response.ok) throw new CustomThemeError("tweakcn could not provide the theme. Try again.");
	if (!body || !mediaType || !/^application\/(?:[a-z0-9.+-]+\+)?json$/.test(mediaType))
		throw new CustomThemeError("tweakcn returned an invalid theme document.");
	const tooLarge = () => new CustomThemeError("The tweakcn theme document is too large.");
	if (Number(response.headers.get("content-length")) > MAX_BYTES) throw tooLarge();

	const reader = body.getReader();
	const bytes = new Uint8Array(MAX_BYTES);
	let size = 0;
	try {
		for (;;) {
			const { value, done } = await reader.read();
			if (done) break;
			if (size + value.byteLength > MAX_BYTES) throw tooLarge();
			bytes.set(value, size);
			size += value.byteLength;
		}
	} finally {
		reader.releaseLock();
	}
	try {
		return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, size)));
	} catch {
		throw new CustomThemeError("tweakcn returned an invalid theme document.");
	}
}

export async function fetchCustomTheme(url: string, fetcher: typeof fetch): Promise<CustomTheme> {
	const id = themeId(url);
	const signal = AbortSignal.timeout(TIMEOUT_MS);
	let response: Response | undefined;
	try {
		response = await fetcher(`${ORIGIN}/r/themes/${id}`, {
			headers: { Accept: "application/json" },
			redirect: "error",
			signal,
		});
		return registryTheme(await readRegistry(response), id);
	} catch (error) {
		if (error instanceof CustomThemeError) throw error;
		if (signal.aborted) throw new CustomThemeError("The tweakcn request timed out. Try again.");
		throw new CustomThemeError("Could not reach tweakcn. Try again.");
	} finally {
		// Stop downloading any response rejected before reaching the end of its stream.
		void response?.body?.cancel().catch(() => undefined);
	}
}
