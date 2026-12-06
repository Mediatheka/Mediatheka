import { randomInt, timingSafeEqual } from "node:crypto";
import type { Context } from "hono";
import { getCookie, setCookie } from "hono/cookie";

// Django's CsrfViewMiddleware as DRF's SessionAuthentication applies it: the web UI reads the
// "csrftoken" cookie and sends it back as X-CSRFToken (frontend/src/functions/APIClient.ts).
export const CSRF_COOKIE = "csrftoken";
const HEADER_SOURCE = "the 'X-Csrftoken' HTTP header";
const CHARS = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";
const SECRET_LENGTH = 32;
const TOKEN_LENGTH = 64;
// CSRF_COOKIE_AGE: one year in seconds.
const COOKIE_AGE = 31449600;
const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS", "TRACE"]);

export type CsrfPolicy = Readonly<{
	/** CSRF_TRUSTED_ORIGINS, see trustedOrigins(). */
	trustedOrigins: readonly string[];
	/** CSRF_COOKIE_SECURE: set with OIDC, as Django does. */
	secureCookie: boolean;
}>;

type Origin = { scheme: string; netloc: string; hostname: string };

// urlsplit without normalisation: Django compares the netloc as written, port included.
function split(url: string): Origin | null {
	const match = /^([A-Za-z][A-Za-z0-9+.-]*):\/\/([^/?#]*)/.exec(url);
	if (!match) return null;
	const scheme = (match[1] ?? "").toLowerCase();
	const netloc = match[2] ?? "";
	const host = netloc.slice(netloc.lastIndexOf("@") + 1);
	const hostname = (
		host.startsWith("[") ? host.slice(0, host.indexOf("]") + 1) : (host.split(":")[0] ?? "")
	).toLowerCase();
	return { scheme, netloc, hostname };
}

/** Django's parse_app_hosts (common/src/helper.py): CSRF_TRUSTED_ORIGINS from APP_HOST. */
export function trustedOrigins(appHost: string): string[] {
	const origins = ["http://localhost", "http://youtube-archivar"];
	for (const host of appHost.split(/\s+/).filter(Boolean)) {
		const parsed = split(host.startsWith("http") ? host : `http://${host}`);
		if (!parsed) continue;
		const port = /:(\d+)$/.exec(parsed.netloc)?.[1];
		origins.push(`${parsed.scheme}://${parsed.hostname}${port ? `:${Number(port)}` : ""}`);
	}
	return origins;
}

// django.utils.http.is_same_domain: a leading dot matches the domain and every subdomain.
function isSameDomain(host: string, pattern: string): boolean {
	if (!pattern) return false;
	const lower = pattern.toLowerCase();
	return (lower.startsWith(".") && (host.endsWith(lower) || host === lower.slice(1))) || lower === host;
}

function randomSecret(): string {
	let secret = "";
	for (let i = 0; i < SECRET_LENGTH; i += 1) secret += CHARS[randomInt(CHARS.length)];
	return secret;
}

function formatProblem(token: string): string | null {
	if (token.length !== SECRET_LENGTH && token.length !== TOKEN_LENGTH) return "has incorrect length";
	if (/[^a-zA-Z0-9]/.test(token)) return "has invalid characters";
	return null;
}

// Django before 4.0 stored masked secrets, and the header may carry a masked token.
function unmask(token: string): string {
	if (token.length !== TOKEN_LENGTH) return token;
	const mask = token.slice(0, SECRET_LENGTH);
	let secret = "";
	for (let i = 0; i < SECRET_LENGTH; i += 1) {
		const index = CHARS.indexOf(token[SECRET_LENGTH + i] ?? "") - CHARS.indexOf(mask[i] ?? "");
		secret += CHARS[(index + CHARS.length) % CHARS.length];
	}
	return secret;
}

function originVerified(c: Context, origin: string, policy: CsrfPolicy): boolean {
	const secure = new URL(c.req.url).protocol === "https:";
	const host = c.req.header("Host");
	if (host && origin === `${secure ? "https" : "http"}://${host}`) return true;
	if (policy.trustedOrigins.some((trusted) => !trusted.includes("*") && trusted === origin)) return true;
	const parsed = split(origin);
	if (!parsed) return false;
	return policy.trustedOrigins
		.filter((trusted) => trusted.includes("*"))
		.map(split)
		.some(
			(trusted) => trusted?.scheme === parsed.scheme && isSameDomain(parsed.netloc, trusted.netloc.replace(/^\*+/, "")),
		);
}

function refererProblem(c: Context, policy: CsrfPolicy): string | null {
	const referer = c.req.header("Referer");
	if (referer === undefined) return "Referer checking failed - no Referer.";
	const parsed = split(referer);
	if (!parsed?.netloc) return "Referer checking failed - Referer is malformed.";
	if (parsed.scheme !== "https") return "Referer checking failed - Referer is insecure while host is secure.";
	const trustedHosts = policy.trustedOrigins.map((trusted) => split(trusted)?.netloc.replace(/^\*+/, "") ?? "");
	if (trustedHosts.some((host) => isSameDomain(parsed.netloc, host))) return null;
	if (isSameDomain(parsed.netloc, c.req.header("Host") ?? "")) return null;
	return `Referer checking failed - ${referer} does not match any trusted origins.`;
}

function tokenProblem(c: Context): string | null {
	const cookie = getCookie(c, CSRF_COOKIE);
	if (cookie === undefined) return "CSRF cookie not set.";
	const cookieProblem = formatProblem(cookie);
	if (cookieProblem) return `CSRF cookie ${cookieProblem}.`;
	const token = c.req.header("X-CSRFToken");
	if (token === undefined) return "CSRF token missing.";
	const problem = formatProblem(token);
	if (problem) return `CSRF token from ${HEADER_SOURCE} ${problem}.`;
	const matches = timingSafeEqual(Buffer.from(unmask(token)), Buffer.from(unmask(cookie)));
	return matches ? null : `CSRF token from ${HEADER_SOURCE} incorrect.`;
}

/**
 * Why a session request fails Django's CSRF check, or null when it passes. Safe methods always pass.
 * Order as in CsrfViewMiddleware.process_view: Origin, then Referer on HTTPS, then the token.
 * The form field csrfmiddlewaretoken is not read: every client sends JSON with the header.
 */
export function csrfProblem(c: Context, policy: CsrfPolicy): string | null {
	if (SAFE_METHODS.has(c.req.method)) return null;
	const origin = c.req.header("Origin");
	if (origin !== undefined) {
		if (!originVerified(c, origin, policy)) {
			return `Origin checking failed - ${origin} does not match any trusted origins.`;
		}
	} else if (new URL(c.req.url).protocol === "https:") {
		const problem = refererProblem(c, policy);
		if (problem) return problem;
	}
	return tokenProblem(c);
}

/** A new CSRF secret on sign-in, like Django's rotate_token(). */
export function rotateCsrfCookie(c: Context, policy: CsrfPolicy): void {
	setCookie(c, CSRF_COOKIE, randomSecret(), {
		maxAge: COOKIE_AGE,
		path: "/",
		sameSite: "Lax",
		secure: policy.secureCookie,
	});
}
