import { randomInt, timingSafeEqual } from "node:crypto";
import { BlockList, isIP } from "node:net";
import type { Context } from "hono";
import { getCookie, setCookie } from "hono/cookie";

// Django's CsrfViewMiddleware as DRF's SessionAuthentication applies it: the web UI reads the
// "csrftoken" cookie and sends it back as X-CSRFToken (frontend/src/functions/APIClient.ts).
export const CSRF_COOKIE = "csrftoken";
const HEADER_SOURCE = "the 'X-Csrftoken' HTTP header";
const POST_SOURCE = "POST";
const FORM_FIELD = "csrfmiddlewaretoken";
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
	/** ALLOWED_HOSTS, see allowedHosts(): only such a Host header counts as the request's own origin. */
	allowedHosts: readonly string[];
	/** Whether X-Forwarded-Proto from this peer address sets the scheme, see trustedProxies(). */
	trustsProxy: (address: string | undefined) => boolean;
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

/** Django's parse_app_hosts (common/src/helper.py): ALLOWED_HOSTS from APP_HOST. */
export function allowedHosts(appHost: string): string[] {
	const hosts = ["localhost", "youtube-archivar"];
	for (const host of appHost.split(/\s+/).filter(Boolean)) {
		const parsed = split(host.startsWith("http") ? host : `http://${host}`);
		// urlparse's hostname drops IPv6 brackets.
		if (parsed) hosts.push(parsed.hostname.replace(/^\[(.*)\]$/, "$1"));
	}
	return hosts;
}

/**
 * uvicorn's proxy_headers with forwarded_allow_ips (FORWARDED_ALLOW_IPS, default 127.0.0.1), which set
 * the scheme Django saw: "*", or a comma-separated list of addresses and networks.
 */
export function trustedProxies(value: string): (address: string | undefined) => boolean {
	if (value.trim() === "*") return () => true;
	const networks = new BlockList();
	const literals = new Set<string>();
	for (const entry of value.split(",").map((item) => item.trim())) {
		const [address = "", prefix] = entry.split("/");
		const family = isIP(address) === 6 ? "ipv6" : "ipv4";
		try {
			if (prefix !== undefined && isIP(address)) networks.addSubnet(address, Number(prefix), family);
			else if (isIP(address)) networks.addAddress(address, family);
			else literals.add(entry);
		} catch {
			literals.add(entry);
		}
	}
	return (address) => {
		if (address === undefined) return false;
		// An IPv4 peer on a dual-stack socket, which Python reports without the prefix.
		const plain = address.replace(/^::ffff:(?=\d+\.\d+\.\d+\.\d+$)/i, "");
		const family = isIP(plain);
		if (family === 0) return literals.has(plain);
		return literals.has(plain) || networks.check(plain, family === 6 ? "ipv6" : "ipv4");
	};
}

type NodeBindings = {
	incoming?: { rawHeaders?: string[]; socket?: { remoteAddress?: string; encrypted?: boolean } };
};

// request.is_secure() under uvicorn: TLS on the socket, or X-Forwarded-Proto from a trusted proxy.
// The URL is not consulted: the Node adapter takes an absolute request target from the client as is.
function isSecure(c: Context, policy: Pick<CsrfPolicy, "trustsProxy">): boolean {
	const incoming = (c.env as NodeBindings | undefined)?.incoming;
	let scheme = incoming?.socket?.encrypted ? "https" : "http";
	if (policy.trustsProxy(incoming?.socket?.remoteAddress)) {
		// uvicorn takes the last X-Forwarded-Proto header line as a whole, and only these values.
		const raw = incoming?.rawHeaders ?? [];
		let forwarded: string | undefined;
		for (let i = 0; i + 1 < raw.length; i += 2) {
			if (raw[i]?.toLowerCase() === "x-forwarded-proto") forwarded = raw[i + 1]?.trim();
		}
		if (forwarded === "http" || forwarded === "https") scheme = forwarded;
	}
	return scheme === "https";
}

// Host header syntax as Django's split_domain_port accepts it.
const HOST_SYNTAX = /^([a-z0-9.-]+|\[[a-f0-9]*:[a-f0-9.:]+\])(?::[0-9]+)?$/;

/**
 * The origin this request was sent to, scheme from the socket or a trusted proxy and the Host header as written;
 * null for a missing or malformed Host. Before any origin is configured, the web setup trusts only this one.
 */
export function requestOrigin(c: Context, policy: Pick<CsrfPolicy, "trustsProxy">): string | null {
	const host = c.req.header("Host")?.toLowerCase();
	if (!host || !HOST_SYNTAX.test(host)) return null;
	return `${isSecure(c, policy) ? "https" : "http"}://${host}`;
}

// HttpRequest.get_host() with DEBUG off: the Host header when ALLOWED_HOSTS has it, else nothing
// (Django raises DisallowedHost; here the host just never counts as trusted).
function validHost(c: Context, policy: CsrfPolicy): string | null {
	const host = c.req.header("Host");
	if (!host) return null;
	const match = HOST_SYNTAX.exec(host.toLowerCase());
	if (!match) return null;
	const domain = (match[1] ?? "").replace(/\.$/, "");
	if (!domain) return null;
	return policy.allowedHosts.some((pattern) => pattern === "*" || isSameDomain(domain, pattern)) ? host : null;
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
	const host = validHost(c, policy);
	if (host && origin === `${isSecure(c, policy) ? "https" : "http"}://${host}`) return true;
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
	const host = validHost(c, policy);
	if (host && isSameDomain(parsed.netloc, host)) return null;
	return `Referer checking failed - ${referer} does not match any trusted origins.`;
}

// request.POST.get("csrfmiddlewaretoken", ""): DRF parses only form bodies; one it cannot read gives "".
async function formToken(c: Context): Promise<string> {
	if (c.req.method !== "POST") return "";
	const mediaType = (c.req.header("Content-Type") ?? "").split(";")[0]?.trim().toLowerCase();
	try {
		if (mediaType === "application/x-www-form-urlencoded") {
			return new URLSearchParams(await c.req.raw.clone().text()).get(FORM_FIELD) ?? "";
		}
		if (mediaType === "multipart/form-data") {
			const value = (await c.req.raw.clone().formData()).get(FORM_FIELD);
			return typeof value === "string" ? value : "";
		}
	} catch {
		return "";
	}
	return "";
}

async function tokenProblem(c: Context): Promise<string | null> {
	const cookie = getCookie(c, CSRF_COOKIE);
	if (cookie === undefined) return "CSRF cookie not set.";
	const cookieProblem = formatProblem(cookie);
	if (cookieProblem) return `CSRF cookie ${cookieProblem}.`;
	// A non-empty form field wins over the header, as in CsrfViewMiddleware._check_token.
	const posted = await formToken(c);
	const token = posted || c.req.header("X-CSRFToken");
	const source = posted ? POST_SOURCE : HEADER_SOURCE;
	if (token === undefined) return "CSRF token missing.";
	const problem = formatProblem(token);
	if (problem) return `CSRF token from ${source} ${problem}.`;
	const matches = timingSafeEqual(Buffer.from(unmask(token)), Buffer.from(unmask(cookie)));
	return matches ? null : `CSRF token from ${source} incorrect.`;
}

/**
 * Why a session request fails Django's CSRF check, or null when it passes. Safe methods always pass.
 * Order as in CsrfViewMiddleware.process_view: Origin, then Referer on HTTPS, then the token.
 */
export async function csrfProblem(c: Context, policy: CsrfPolicy): Promise<string | null> {
	if (SAFE_METHODS.has(c.req.method)) return null;
	const origin = c.req.header("Origin");
	if (origin !== undefined) {
		if (!originVerified(c, origin, policy)) {
			return `Origin checking failed - ${origin} does not match any trusted origins.`;
		}
	} else if (isSecure(c, policy)) {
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
