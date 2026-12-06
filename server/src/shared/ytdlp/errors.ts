// Fixed diagnostic categories, ported from diagnostic_reason in backend/download/src/yt_dlp_base.py.
// The first matching category wins, so the order is part of the contract.
const CATEGORIES = [
	["bot", ["not a bot", "bot detection"]],
	["members", ["members-only", "members only", "join this channel"]],
	["private", ["private video", "private playlist"]],
	["auth", ["sign in", "login required", "not logged in", "must be signed in", "cookies", "authentication"]],
	["format", ["requested format", "no video formats", "formats missing"]],
	["unavailable", ["unavailable", "removed", "not available"]],
	["rate_limit", ["http error 429", "http status 429", "too many requests"]],
	["http", ["http error", "http status", "403 forbidden"]],
	["network", ["timed out", "name resolution", "connection", "network"]],
	["js-runtime", ["javascript runtime", "js runtime"]],
	["signature", ["signature", "nsig", "n challenge"]],
] as const;

export type DiagnosticReason = (typeof CATEGORIES)[number][0] | "unknown";

/** Only a fixed category, never external diagnostic text, may enter logs. */
export function diagnosticReason(message: unknown): DiagnosticReason {
	const text = String(message ?? "").toLowerCase();
	for (const [name, markers] of CATEGORIES) {
		if (markers.some((marker) => text.includes(marker))) return name;
	}
	return "unknown";
}

/** The classes callers act on (issue the download queue); the finer reason stays available. */
export type FailureKind = "unavailable" | "private" | "members_only" | "rate_limited" | "other";

export function failureKind(reason: DiagnosticReason): FailureKind {
	switch (reason) {
		case "unavailable":
			return "unavailable";
		case "private":
			return "private";
		case "members":
			return "members_only";
		case "rate_limit":
			return "rate_limited";
		default:
			return "other";
	}
}

export const INVALID_COOKIE_FILE = "Invalid cookie file";
export const NO_PODCASTS_TAB = "This channel does not have a podcasts tab";

/**
 * An expected failure of one request. `message` is yt-dlp's own text, kept for the
 * records that store it today (the download queue's error message); it can name
 * URLs and must never be logged. `reason` and `kind` are safe to log.
 */
export type YtDlpFailure = Readonly<{
	kind: FailureKind;
	reason: DiagnosticReason | "invalid_cookie" | "no_tab" | "incomplete";
	message: string;
}>;

export function failure(message: string): YtDlpFailure {
	const reason = diagnosticReason(message);
	return { kind: failureKind(reason), reason, message };
}

/**
 * Raised instead of returning a failure when the whole job should stop: YouTube's
 * bot check or a lost network (Django raised ConnectionError for both).
 */
export class YtDlpAbortError extends Error {
	readonly reason: "bot" | "network";

	constructor(reason: "bot" | "network") {
		super(reason === "bot" ? "YouTube bot detection, abort!" : "lost the internet, abort!");
		this.name = "YtDlpAbortError";
		this.reason = reason;
	}
}

/** The yt-dlp process itself failed: it could not start, crashed, broke the protocol or timed out. */
export class YtDlpProcessError extends Error {
	readonly exitCode: number | null;

	constructor(message: string, exitCode: number | null = null) {
		super(message);
		this.name = "YtDlpProcessError";
		this.exitCode = exitCode;
	}
}

/** A download was stopped through its abort signal. */
export class YtDlpCancelledError extends Error {
	constructor() {
		super("yt-dlp request cancelled");
		this.name = "YtDlpCancelledError";
	}
}

/** Video IDs are the only request detail allowed in diagnostics (safe_video_id, watch_video_id). */
export function safeVideoId(value: unknown): string {
	return typeof value === "string" && /^[A-Za-z0-9_-]{11}$/.test(value) ? value : "unknown";
}

export function watchVideoId(url: string): string {
	try {
		const parsed = new URL(url);
		if (
			parsed.username ||
			parsed.password ||
			!["https:", "http:"].includes(parsed.protocol) ||
			!["www.youtube.com", "youtube.com"].includes(parsed.host) ||
			parsed.pathname !== "/watch"
		) {
			return "unknown";
		}
		const values = parsed.searchParams.getAll("v");
		return values.length === 1 ? safeVideoId(values[0]) : "unknown";
	} catch {
		return "unknown";
	}
}
