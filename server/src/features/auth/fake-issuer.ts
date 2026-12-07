import { createHash, randomBytes } from "node:crypto";
import { exportJWK, generateKeyPair, type JWTPayload, SignJWT } from "jose";
import type { OidcTransport } from "./oidc.ts";

/** Authentik's layout: per-application issuer with trailing slash, shared authorize/token endpoints. */
export const ORIGIN = "https://idp.example.test";
export const ISSUER = `${ORIGIN}/application/o/yt/`;
export const CLIENT_ID = "example-client";
export const CLIENT_SECRET = "test-only-client-secret";
export const REDIRECT_URI = "https://yt.example.com/api/user/oidc/callback/";

export const OIDC_SETTINGS = {
	APP_OIDC_ISSUER: ISSUER,
	APP_OIDC_CLIENT_ID: CLIENT_ID,
	APP_OIDC_CLIENT_SECRET: CLIENT_SECRET,
	APP_OIDC_REDIRECT_URI: REDIRECT_URI,
	APP_OIDC_ADMIN_GROUP: "yt-admins",
};

type Grant = { nonce: string; challenge: string; redirectUri: string; claims: JWTPayload };

/**
 * A local OIDC provider double, like the one spike (d) used. The browser part (authorize) is a method;
 * every request the server makes goes through transport.fetch, which never follows a redirect itself.
 */
export async function createFakeIssuer() {
	const signing = await generateKeyPair("RS256", { extractable: true });
	const foreign = await generateKeyPair("RS256", { extractable: true });
	const jwk = { ...(await exportJWK(signing.publicKey)), kid: "k1", alg: "RS256", use: "sig" };
	const grants = new Map<string, Grant>();
	const requests: { method: string; url: string; headers: Headers; body: string }[] = [];

	const defaults = {
		issuer: ISSUER,
		authorization_endpoint: `${ORIGIN}/application/o/authorize/`,
		token_endpoint: `${ORIGIN}/application/o/token/`,
		userinfo_endpoint: `${ORIGIN}/application/o/userinfo/`,
		end_session_endpoint: `${ORIGIN}/application/o/yt/end-session/`,
		jwks_uri: `${ORIGIN}/application/o/yt/jwks/`,
		id_token_signing_alg_values_supported: ["RS256"],
	};
	const issuer = {
		metadata: { ...defaults } as Record<string, unknown>,
		/** Changes the next ID token: claims merged in, or signed by another key. */
		tamper: {} as { claims?: JWTPayload; foreignKey?: boolean; nonce?: string },
		/** Per path: answer with this response instead (redirects, errors) or never answer. */
		override: new Map<string, () => Response | "hang">(),
		requests,

		/** Back to a well-behaved provider, for tests that share one. */
		reset(): void {
			issuer.metadata = { ...defaults };
			issuer.tamper = {};
			issuer.override.clear();
			requests.length = 0;
		},

		/** The user approves at the provider; answers the callback URL the provider redirects the browser to. */
		authorize(location: string, claims: JWTPayload): string {
			const url = new URL(location);
			const code = randomBytes(16).toString("hex");
			grants.set(code, {
				nonce: url.searchParams.get("nonce") ?? "",
				challenge: url.searchParams.get("code_challenge") ?? "",
				redirectUri: url.searchParams.get("redirect_uri") ?? "",
				claims,
			});
			const callback = new URL(url.searchParams.get("redirect_uri") ?? "");
			callback.searchParams.set("code", code);
			callback.searchParams.set("state", url.searchParams.get("state") ?? "");
			return `${callback.pathname}${callback.search}`;
		},

		/** The provider refuses (prompt=none without a provider session, for example). */
		refuse(location: string, error: string): string {
			const url = new URL(location);
			const callback = new URL(url.searchParams.get("redirect_uri") ?? "");
			callback.searchParams.set("error", error);
			callback.searchParams.set("error_description", "secret detail");
			callback.searchParams.set("state", url.searchParams.get("state") ?? "");
			return `${callback.pathname}${callback.search}`;
		},
	};

	async function token(request: Request, body: string): Promise<Response> {
		const form = new URLSearchParams(body);
		const expected = `Basic ${Buffer.from(`${CLIENT_ID}:${CLIENT_SECRET}`).toString("base64")}`;
		if (request.headers.get("Authorization") !== expected)
			return Response.json({ error: "invalid_client" }, { status: 401 });
		const grant = grants.get(form.get("code") ?? "");
		grants.delete(form.get("code") ?? "");
		const verifier = form.get("code_verifier") ?? "";
		const challenge = createHash("sha256").update(verifier).digest("base64url");
		if (
			!grant ||
			form.get("grant_type") !== "authorization_code" ||
			form.get("redirect_uri") !== grant.redirectUri ||
			challenge !== grant.challenge
		) {
			return Response.json({ error: "invalid_grant" }, { status: 400 });
		}
		const now = Math.floor(Date.now() / 1000);
		const idToken = await new SignJWT({
			iss: ISSUER,
			aud: CLIENT_ID,
			iat: now,
			exp: now + 300,
			nonce: issuer.tamper.nonce ?? grant.nonce,
			...grant.claims,
			...issuer.tamper.claims,
		})
			.setProtectedHeader({ alg: "RS256", kid: "k1" })
			.sign(issuer.tamper.foreignKey ? foreign.privateKey : signing.privateKey);
		return Response.json({
			access_token: "provider-access-token",
			token_type: "Bearer",
			id_token: idToken,
			expires_in: 300,
		});
	}

	async function answer(request: Request): Promise<Response | "hang"> {
		const url = new URL(request.url);
		const body = request.method === "POST" ? await request.text() : "";
		requests.push({ method: request.method, url: request.url, headers: request.headers, body });
		const override = issuer.override.get(url.pathname);
		if (override) return override();
		if (url.origin !== ORIGIN) return new Response("unknown host", { status: 502 });
		if (url.pathname === "/application/o/yt/.well-known/openid-configuration") return Response.json(issuer.metadata);
		if (url.pathname === "/application/o/yt/jwks/") return Response.json({ keys: [jwk] });
		if (url.pathname === "/application/o/token/" && request.method === "POST") return token(request, body);
		return new Response("not found", { status: 404 });
	}

	const transport: Required<OidcTransport> = {
		timeoutMs: 200,
		fetch: async (input, init) => {
			const request = new Request(input, init);
			// fetch with redirect "manual" hands a redirect back as it is; the double never follows one either.
			const result = await answer(request);
			if (result !== "hang") return result;
			return new Promise<Response>((_, reject) => {
				const signal = init?.signal;
				if (!signal) return;
				signal.addEventListener("abort", () => reject(signal.reason), { once: true });
			});
		},
	};

	return { issuer, transport };
}
