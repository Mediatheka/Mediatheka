import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, randomUUID } from "node:crypto";
import type { BetterAuthPlugin } from "better-auth";
import type { OAuth2Tokens, OAuthProvider } from "better-auth/oauth2";
import { createLocalJWKSet, type JSONWebKeySet, type JWTPayload, jwtVerify } from "jose";
import { oidcProviderId, unusableSubject } from "../../shared/db/django.ts";

/** The registered callback; Authentik's client configuration names exactly this path. */
export const CALLBACK_PATH = "/api/user/oidc/callback/";
// Authlib's default_timeout in user/oidc.py.
export const PROVIDER_TIMEOUT_MS = 10_000;
const SCOPES = ["openid", "profile", "email"];
// Provider answers meaning "no session here" to a prompt=none request (user/oidc.py SILENT_ERRORS).
export const SILENT_ERRORS = new Set([
	"login_required",
	"consent_required",
	"interaction_required",
	"account_selection_required",
]);

export type OidcSettings = {
	APP_OIDC_ISSUER: string;
	APP_OIDC_CLIENT_ID: string;
	APP_OIDC_CLIENT_SECRET: string;
	APP_OIDC_REDIRECT_URI: string;
	APP_OIDC_ADMIN_GROUP: string;
};

/** The provider transport; tests hand in a fetch that reaches a local fake issuer. */
export type OidcTransport = { fetch?: typeof fetch; timeoutMs?: number };

export class OidcError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "OidcError";
	}
}

/** user/oidc.py https_url: HTTPS with a host, no credentials, query or fragment. */
export function httpsUrl(value: unknown): URL {
	let url: URL;
	try {
		url = new URL(typeof value === "string" ? value : "");
	} catch {
		throw new OidcError("Invalid OIDC configuration");
	}
	// URL drops an empty "?" or "#"; Django's urlsplit sees no query or fragment there either.
	if (url.protocol !== "https:" || !url.hostname || url.username || url.password || url.hash || url.search) {
		throw new OidcError("Invalid OIDC configuration");
	}
	return url;
}

type Config = { issuer: string; issuerUrl: URL; clientId: string; clientSecret: string; redirectUri: string };

/** user/oidc.py client(): partial or non-HTTPS configuration cannot authenticate. */
function readConfig(settings: OidcSettings): Config {
	const issuer = settings.APP_OIDC_ISSUER;
	const issuerUrl = httpsUrl(issuer);
	if (issuer.length > 512) throw new OidcError("Invalid issuer");
	const callback = httpsUrl(settings.APP_OIDC_REDIRECT_URI);
	if (callback.pathname !== CALLBACK_PATH || !settings.APP_OIDC_CLIENT_ID || !settings.APP_OIDC_CLIENT_SECRET) {
		throw new OidcError("Invalid OIDC configuration");
	}
	return {
		issuer,
		issuerUrl,
		clientId: settings.APP_OIDC_CLIENT_ID,
		clientSecret: settings.APP_OIDC_CLIENT_SECRET,
		redirectUri: settings.APP_OIDC_REDIRECT_URI,
	};
}

type Metadata = { authorizationEndpoint: URL; tokenEndpoint: URL; jwksUri: URL; raw: Record<string, unknown> };

function sameOrigin(endpoint: URL, issuer: URL): boolean {
	return endpoint.hostname === issuer.hostname && endpoint.port === issuer.port;
}

function isObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Every provider request: bounded in time, never following a redirect (user/oidc.py ProviderSession). */
async function providerRequest(transport: Required<OidcTransport>, url: URL, init: RequestInit = {}): Promise<unknown> {
	const signal = AbortSignal.timeout(transport.timeoutMs);
	const response = await transport.fetch(url, { ...init, redirect: "manual", signal });
	if (response.type === "opaqueredirect" || (response.status >= 300 && response.status < 400)) {
		throw new OidcError("Provider redirect rejected");
	}
	if (!response.ok) throw new OidcError(`Provider answered ${response.status}`);
	return response.json();
}

/**
 * Discovery as user/oidc.py client() checks it: issuer.rstrip("/") plus the well-known path, the exact
 * issuer string, HTTPS endpoints on the issuer's origin, and RS256 among the signing algorithms.
 */
async function discover(config: Config, transport: Required<OidcTransport>): Promise<Metadata> {
	const url = httpsUrl(`${config.issuer.replace(/\/+$/, "")}/.well-known/openid-configuration`);
	const raw = await providerRequest(transport, url, { headers: { Accept: "application/json" } });
	if (!isObject(raw) || raw.issuer !== config.issuer) throw new OidcError("Issuer mismatch");
	const endpoints = [raw.authorization_endpoint, raw.token_endpoint, raw.jwks_uri].map((value) => {
		const endpoint = httpsUrl(value ?? "");
		if (!sameOrigin(endpoint, config.issuerUrl)) throw new OidcError("Provider endpoint origin mismatch");
		return endpoint;
	});
	const algorithms = raw.id_token_signing_alg_values_supported;
	if (!Array.isArray(algorithms) || !algorithms.includes("RS256")) throw new OidcError("Unsupported signing algorithm");
	const [authorizationEndpoint, tokenEndpoint, jwksUri] = endpoints as [URL, URL, URL];
	return { authorizationEndpoint, tokenEndpoint, jwksUri, raw };
}

/** One sign-in request: discovery runs at most once, and the verified claims reach the session hook. */
type Flow = { metadata: () => Promise<Metadata>; claims?: JWTPayload };

function base64url(bytes: Buffer): string {
	return bytes.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** user/oidc.py sync_admin: the configured group in a list of strings grants admin; anything else revokes it. */
export function adminFromClaims(claims: JWTPayload, group: string): boolean {
	const groups = claims.groups;
	return Boolean(
		group && Array.isArray(groups) && groups.every((item) => typeof item === "string") && groups.includes(group),
	);
}

/** user/oidc.py safe_next: a local path, or "/". */
export function safeNext(value: string | undefined): string {
	if (!value) return "/";
	// Python's unquote: valid escapes decode as UTF-8, anything else stays as written.
	const decoded = value.replace(/(?:%[0-9A-Fa-f]{2})+/g, (run) =>
		new TextDecoder().decode(Uint8Array.from(run.slice(1).split("%"), (hex) => Number.parseInt(hex, 16))),
	);
	if (
		!value.startsWith("/") ||
		decoded.startsWith("//") ||
		decoded.includes("\\") ||
		[...decoded].some((char) => (char.codePointAt(0) ?? 0) <= 32 || char.codePointAt(0) === 127)
	) {
		return "/";
	}
	return value;
}

/**
 * Generic OIDC for Better Auth with the checks of user/oidc.py. Better Auth owns state, PKCE (S256),
 * nonce, accounts and sessions; this module owns everything that talks to the provider, because the
 * genericOAuth plugin's discovery has no HTTPS, origin or timeout checks.
 */
/** After the ID token checks out: makes sure the identity has its account (accounts.ts resolveOidcAccount). */
export type ResolveIdentity = (providerId: string, subject: string) => Promise<unknown>;

export function createOidc(
	settings: OidcSettings,
	transportOptions: OidcTransport = {},
	resolveIdentity?: ResolveIdentity,
) {
	const transport: Required<OidcTransport> = {
		fetch: transportOptions.fetch ?? fetch,
		timeoutMs: transportOptions.timeoutMs ?? PROVIDER_TIMEOUT_MS,
	};
	const enabled = Boolean(settings.APP_OIDC_ISSUER);
	const providerId = oidcProviderId(settings.APP_OIDC_ISSUER);
	const flows = new AsyncLocalStorage<Flow>();

	function currentFlow(): Flow {
		const flow = flows.getStore();
		if (!flow) throw new OidcError("OIDC request outside a sign-in");
		return flow;
	}

	/** Runs Better Auth inside one sign-in request; configuration errors surface before any provider request. */
	function run<T>(work: () => Promise<T>): Promise<T> {
		const config = readConfig(settings);
		let metadata: Promise<Metadata> | undefined;
		const flow: Flow = {
			metadata: () => {
				metadata ??= discover(config, transport);
				return metadata;
			},
		};
		return flows.run(flow, work);
	}

	async function verifyIdToken(
		config: Config,
		metadata: Metadata,
		idToken: string,
		nonce: string,
		accessToken: string | undefined,
	): Promise<JWTPayload> {
		const jwks = await providerRequest(transport, metadata.jwksUri, { headers: { Accept: "application/json" } });
		if (!isObject(jwks) || !Array.isArray(jwks.keys)) throw new OidcError("Invalid JWKS");
		// Authlib's leeway=0, RS256 only whatever the metadata lists, and the exact issuer and client.
		const { payload } = await jwtVerify(idToken, createLocalJWKSet(jwks as unknown as JSONWebKeySet), {
			issuer: config.issuer,
			audience: config.clientId,
			algorithms: ["RS256"],
			requiredClaims: ["iss", "sub", "aud", "exp", "iat"],
			clockTolerance: 0,
		});
		if (payload.nonce !== nonce) throw new OidcError("ID token nonce mismatch");
		// The rest of Authlib's CodeIDToken validation (user/oidc.py authorize_access_token), which jose leaves out.
		// jose checks iat's age only with maxTokenAge; Authlib refuses an iat in the future, without leeway.
		if (typeof payload.iat !== "number" || payload.iat > Math.floor(Date.now() / 1000)) {
			throw new OidcError("ID token issued in the future");
		}
		// validate_azp: required when the audience is anything but this client alone, and then this client.
		const audiences = Array.isArray(payload.aud) ? payload.aud : [payload.aud];
		const soleAudience = audiences.length === 1 && audiences[0] === config.clientId;
		if (!soleAudience && payload.azp === undefined) throw new OidcError("ID token without authorized party");
		if (payload.azp !== undefined && payload.azp !== config.clientId) throw new OidcError("ID token for another party");
		// validate_at_hash: when both are present, the left half of SHA-256 (RS256) of the access token.
		if (payload.at_hash !== undefined && accessToken !== undefined) {
			const digest = createHash("sha256").update(accessToken, "ascii").digest();
			if (payload.at_hash !== base64url(digest.subarray(0, digest.length / 2))) {
				throw new OidcError("ID token access token hash mismatch");
			}
		}
		return payload;
	}

	const provider: OAuthProvider<JWTPayload> = {
		id: providerId,
		name: "Authentik",
		issuer: settings.APP_OIDC_ISSUER,
		// Better Auth mints a nonce per sign-in and refuses a callback whose state lost it.
		requiresIdTokenNonce: true,
		async createAuthorizationURL({ state, codeVerifier, idTokenNonce, additionalParams }) {
			const config = readConfig(settings);
			const { authorizationEndpoint } = await currentFlow().metadata();
			if (!idTokenNonce) throw new OidcError("Missing nonce");
			const url = new URL(authorizationEndpoint);
			const challenge = base64url(createHash("sha256").update(codeVerifier).digest());
			for (const [name, value] of Object.entries({
				response_type: "code",
				client_id: config.clientId,
				redirect_uri: config.redirectUri,
				scope: SCOPES.join(" "),
				state,
				nonce: idTokenNonce,
				code_challenge: challenge,
				code_challenge_method: "S256",
			})) {
				url.searchParams.set(name, value);
			}
			// Only prompt=none is ever forwarded (user/oidc.py silent_request).
			if (additionalParams?.prompt === "none") url.searchParams.set("prompt", "none");
			return url;
		},
		async validateAuthorizationCode({ code, codeVerifier }) {
			const config = readConfig(settings);
			const { tokenEndpoint } = await currentFlow().metadata();
			if (!codeVerifier) throw new OidcError("Missing code verifier");
			// client_secret_basic as RFC 6749 2.3.1 encodes it.
			const basic = Buffer.from(
				`${encodeURIComponent(config.clientId)}:${encodeURIComponent(config.clientSecret)}`,
			).toString("base64");
			const body = await providerRequest(transport, tokenEndpoint, {
				method: "POST",
				headers: {
					Authorization: `Basic ${basic}`,
					"Content-Type": "application/x-www-form-urlencoded",
					Accept: "application/json",
				},
				body: new URLSearchParams({
					grant_type: "authorization_code",
					code,
					redirect_uri: config.redirectUri,
					code_verifier: codeVerifier,
				}),
			});
			if (!isObject(body) || typeof body.id_token !== "string") throw new OidcError("Token response without ID token");
			const tokens: OAuth2Tokens = { idToken: body.id_token, tokenType: "Bearer" };
			if (typeof body.access_token === "string") tokens.accessToken = body.access_token;
			return tokens;
		},
		async getUserInfo(tokens) {
			if (!tokens.idToken || !tokens.expectedIdTokenNonce) return null;
			const config = readConfig(settings);
			const flow = currentFlow();
			let claims: JWTPayload;
			try {
				claims = await verifyIdToken(
					config,
					await flow.metadata(),
					tokens.idToken,
					tokens.expectedIdTokenNonce,
					tokens.accessToken,
				);
			} catch {
				return null;
			}
			// user/oidc.py resolve_account: a subject is a non-empty string of at most 255 characters, counted as
			// Python does (code points). Better Auth cannot key "null", "undefined" or a blank one; the conversion
			// refuses those, so none exists.
			if (typeof claims.sub !== "string" || [...claims.sub].length > 255 || unusableSubject(claims.sub)) return null;
			flow.claims = claims;
			// The account exists before Better Auth looks for it; Better Auth never creates OIDC users itself.
			await resolveIdentity?.(providerId, claims.sub);
			// Names and email never link accounts; a fresh placeholder can match no stored address.
			return {
				user: { name: "", email: `pending-${randomUUID()}@accounts.invalid`, emailVerified: false },
				data: claims,
			};
		},
		accountSubject: ({ profile }) => profile.sub ?? "",
		disableSignUp: true,
	};

	const plugin = {
		id: "youtube-archivar-oidc",
		init: (ctx) => ({ context: { socialProviders: [provider, ...ctx.socialProviders] } }),
	} satisfies BetterAuthPlugin;

	/** The provider's end-session URL for a federated account (user/oidc.py logout_url), or null. */
	async function logoutUrl(): Promise<string | null> {
		try {
			const config = readConfig(settings);
			const { raw } = await discover(config, transport);
			const endpoint = httpsUrl(raw.end_session_endpoint ?? "");
			if (!sameOrigin(endpoint, config.issuerUrl)) throw new OidcError("Provider endpoint origin mismatch");
			const callback = httpsUrl(config.redirectUri);
			// No id_token_hint: provider tokens are never stored.
			const query = new URLSearchParams({
				client_id: config.clientId,
				post_logout_redirect_uri: `${callback.protocol}//${callback.host}/login/?logged_out=1`,
			});
			return `${endpoint.href}?${query}`;
		} catch {
			console.warn("OIDC logout URL unavailable");
			return null;
		}
	}

	return {
		enabled,
		providerId,
		plugin,
		run,
		logoutUrl,
		/** The verified claims of the sign-in in progress, if this request is one. */
		claims: (): JWTPayload | undefined => flows.getStore()?.claims,
		/** Whether this request is an OIDC sign-in (account creation happens only there). */
		inFlow: (): boolean => flows.getStore() !== undefined,
	};
}

export type Oidc = ReturnType<typeof createOidc>;
