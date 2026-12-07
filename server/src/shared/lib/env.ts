import { randomUUID } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { z } from "zod";

// The variable names and defaults are the Django contract (backend/common/src/env_settings.py,
// backend/config/settings.py, the envcheck command); production sets them, so none is renamed.

export type Env = Readonly<{
	TZ: string;
	DISABLE_STATIC_AUTH: boolean;
	DISABLE_CORS: boolean;
	APP_HOST: string;
	APP_PORT: number;
	APP_USERNAME: string | null;
	APP_PASSWORD: string;
	APP_MEDIA_DIR: string;
	APP_APP_DIR: string;
	APP_CACHE_DIR: string;
	APP_START: string;
	APP_LOGIN_AUTH_MODE: "single" | "local";
	APP_OIDC_ISSUER: string;
	APP_OIDC_CLIENT_ID: string;
	APP_OIDC_CLIENT_SECRET: string;
	APP_OIDC_REDIRECT_URI: string;
	APP_OIDC_ADMIN_GROUP: string;
	APP_AUTO_UPDATE_YTDLP: "release" | "nightly" | null;
	POSTGRES_HOST: string;
	POSTGRES_PORT: number;
	POSTGRES_DB: string;
	POSTGRES_USER: string;
	POSTGRES_PASSWORD: string;
	/** uvicorn's trusted proxies: X-Forwarded-Proto from these peers sets the request scheme. */
	FORWARDED_ALLOW_IPS: string;
	/**
	 * The whole environment of yt-dlp, ffmpeg, ffprobe and the tag helper: PATH, HOME, the locale and TZ only, so no
	 * database password, OIDC secret or session key reaches a subprocess.
	 */
	SUBPROCESS_ENV: Readonly<Record<string, string>>;
}>;

/** uvicorn's default for forwarded_allow_ips. */
export const DEFAULT_FORWARDED_ALLOW_IPS = "127.0.0.1";

export type EnvSource = Readonly<Record<string, string | undefined>>;

export class EnvError extends Error {
	readonly problems: readonly string[];

	constructor(problems: readonly string[]) {
		super(`invalid environment:\n${problems.map((problem) => `  ${problem}`).join("\n")}`);
		this.name = "EnvError";
		this.problems = problems;
	}
}

const INSTALLATION = "https://github.com/Mediatheka/mediatheka#install";

// Rejected since earlier releases (envcheck UNEXPECTED_ENV_VARS).
const REMOVED: Readonly<Record<string, string>> = {
	ENABLE_CAST: "That is now a toggle in setting and DISABLE_STATIC_AUTH",
	APP_BACKEND_PORT: "That is removed, only APP_PORT is needed",
	HOST_UID: "Removed, start container under dedicated user instead",
	HOST_GID: "Removed, start container under dedicated user instead",
};

// LDAP and forward-auth sign-in are dropped; OIDC is the only external sign-in.
// The switches that turned them on stop the server; their leftover settings only warn.
const RETIRED_AUTH_SWITCHES = ["APP_LDAP", "APP_ENABLE_AUTH_PROXY"];
const RETIRED_AUTH_SETTINGS = /^(APP_LDAP_|APP_AUTH_PROXY_)/;
const RETIRED_AUTH_MODES = new Set(["ldap", "ldap_local", "forwardauth"]);

const port = z.coerce.number().int().min(1).max(65535);

function isTimeZone(value: string): boolean {
	try {
		new Intl.DateTimeFormat("en", { timeZone: value });
		return true;
	} catch {
		return false;
	}
}

// Django joins a missing leading slash onto these directories (get_media_root, get_cache_root).
function rooted(value: string): string {
	return value.startsWith("/") ? value : `/${value}`;
}

export type ReadSecretFile = (path: string) => string;

export const readSecretFile: ReadSecretFile = (path) => {
	if (!statSync(path).isFile()) throw new Error("not a file");
	return readFileSync(path, "utf8");
};

export type ParsedEnv = { env: Env; warnings: readonly string[] };

/** Parses the environment once; every problem is reported, each naming its variable. */
export function parseEnv(source: EnvSource, readFile: ReadSecretFile = readSecretFile): ParsedEnv {
	const problems: string[] = [];
	const warnings: string[] = [];
	const has = (name: string) => source[name] !== undefined;
	const text = (name: string, fallback = "") => source[name] ?? fallback;
	// Django treats every non-empty value as true, "false" included.
	const flag = (name: string) => Boolean(source[name]);

	// A plain value wins over its _FILE variant, as in get_password_from_file.
	const secret = (name: string, required: boolean): string => {
		const value = source[name];
		if (value !== undefined) return value;
		const path = source[`${name}_FILE`];
		if (path === undefined) {
			if (required) problems.push(`${name}: expected ${name} or ${name}_FILE to be set, see ${INSTALLATION}`);
			return "";
		}
		try {
			return readFile(path).trim();
		} catch {
			problems.push(`${name}_FILE: ${path} is not a readable file`);
			return "";
		}
	};

	const number = (name: string, fallback: string): number => {
		const parsed = port.safeParse(text(name, fallback));
		if (parsed.success) return parsed.data;
		problems.push(`${name}: expected a port number from 1 to 65535, got "${text(name)}"`);
		return 0;
	};

	for (const [name, reason] of Object.entries(REMOVED)) {
		if (source[name]) problems.push(`${name}: unexpected variable, ${reason}`);
	}
	for (const name of RETIRED_AUTH_SWITCHES) {
		if (source[name]) {
			problems.push(`${name}: LDAP and forward-auth sign-in were removed; use OIDC (APP_OIDC_*) or local accounts`);
		}
	}
	for (const name of Object.keys(source).sort()) {
		if (RETIRED_AUTH_SETTINGS.test(name) && source[name]) {
			warnings.push(`${name}: ignored, LDAP and forward-auth sign-in were removed`);
		}
	}

	const authMode = text("APP_LOGIN_AUTH_MODE").toLowerCase() || "single";
	if (RETIRED_AUTH_MODES.has(authMode)) {
		problems.push(
			`APP_LOGIN_AUTH_MODE: "${authMode}" was removed with LDAP and forward-auth sign-in; use "single" or "local"`,
		);
	}

	const oidcIssuer = text("APP_OIDC_ISSUER");
	const oidcClientId = text("APP_OIDC_CLIENT_ID");
	const oidcRedirectUri = text("APP_OIDC_REDIRECT_URI");
	const staticAuthDisabled = flag("DISABLE_STATIC_AUTH");
	if (oidcIssuer && staticAuthDisabled) {
		problems.push(
			"DISABLE_STATIC_AUTH: cannot be combined with APP_OIDC_ISSUER, public media bypasses per-user library isolation",
		);
	}

	// With OIDC there is no environment account.
	if (!has("APP_USERNAME") && !oidcIssuer) {
		problems.push(`APP_USERNAME: expected to be set, see ${INSTALLATION}`);
	}
	if (!has("APP_HOST")) problems.push(`APP_HOST: expected to be set, see ${INSTALLATION}`);

	const timeZone = text("TZ", "UTC");
	if (!isTimeZone(timeZone)) problems.push(`TZ: unknown time zone "${timeZone}"`);

	const ytdlpUpdate = text("APP_AUTO_UPDATE_YTDLP").toLowerCase();

	const env: Env = {
		TZ: timeZone,
		DISABLE_STATIC_AUTH: staticAuthDisabled,
		DISABLE_CORS: flag("DISABLE_CORS"),
		APP_HOST: text("APP_HOST"),
		APP_PORT: number("APP_PORT", "8000"),
		APP_USERNAME: source.APP_USERNAME ?? null,
		APP_PASSWORD: secret("APP_PASSWORD", true),
		APP_MEDIA_DIR: rooted(text("APP_MEDIA_DIR", "/youtube")),
		APP_APP_DIR: text("APP_APP_DIR", "/app"),
		APP_CACHE_DIR: rooted(text("APP_CACHE_DIR", "/cache")),
		APP_START: text("APP_START") || randomUUID().replaceAll("-", ""),
		APP_LOGIN_AUTH_MODE: authMode === "local" ? "local" : "single",
		APP_OIDC_ISSUER: oidcIssuer,
		APP_OIDC_CLIENT_ID: oidcClientId,
		APP_OIDC_CLIENT_SECRET:
			oidcIssuer || oidcClientId || oidcRedirectUri ? secret("APP_OIDC_CLIENT_SECRET", false) : "",
		APP_OIDC_REDIRECT_URI: oidcRedirectUri,
		APP_OIDC_ADMIN_GROUP: text("APP_OIDC_ADMIN_GROUP").trim(),
		APP_AUTO_UPDATE_YTDLP: ytdlpUpdate === "release" || ytdlpUpdate === "nightly" ? ytdlpUpdate : null,
		POSTGRES_HOST: text("POSTGRES_HOST", "postgres"),
		POSTGRES_PORT: number("POSTGRES_PORT", "5432"),
		POSTGRES_DB: text("POSTGRES_DB", "youtube_archivar"),
		POSTGRES_USER: text("POSTGRES_USER", "app"),
		POSTGRES_PASSWORD: secret("POSTGRES_PASSWORD", true),
		FORWARDED_ALLOW_IPS: text("FORWARDED_ALLOW_IPS", DEFAULT_FORWARDED_ALLOW_IPS),
		SUBPROCESS_ENV: Object.freeze(
			Object.fromEntries(
				[
					["PATH", source.PATH ?? "/usr/local/bin:/usr/bin:/bin"],
					["HOME", source.HOME],
					["LANG", source.LANG],
					["LC_ALL", source.LC_ALL],
					["TZ", timeZone],
				].filter((pair): pair is [string, string] => typeof pair[1] === "string"),
			),
		),
	};

	if (problems.length > 0) throw new EnvError(problems);
	return { env: Object.freeze(env), warnings };
}

/** The only reader of process.env. */
export function loadEnv(): Env {
	const { env, warnings } = parseEnv(process.env);
	for (const warning of warnings) console.warn(warning);
	return env;
}
