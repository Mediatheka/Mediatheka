import { randomUUID } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { z } from "zod";
import { readStoredSetup, SetupFileError, type StoredSetup, setupFilePath } from "./setup-file.ts";

// The variable names and defaults are the Django contract (django:common/src/env_settings.py,
// django:config/settings.py, the envcheck command); production sets them, so none is renamed.

export type Env = Readonly<{
	TZ: string;
	DISABLE_STATIC_AUTH: boolean;
	DISABLE_CORS: boolean;
	APP_HOST: string;
	APP_PORT: number;
	APP_USERNAME: string | null;
	APP_PASSWORD: string;
	APP_MEDIA_DIR: string;
	/** The audiobooks root; a missing or unwritable folder only turns that feature off. */
	APP_AUDIOBOOKS_DIR: string;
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
	 * Where the database connection comes from: the environment (POSTGRES_PASSWORD or its file, as every install
	 * before the web setup) or the web setup's file in the cache folder. The environment wins.
	 */
	DATABASE_FROM: "environment" | "setup";
	/** Where the first administrator comes from: APP_USERNAME with APP_PASSWORD or OIDC, or the web setup. */
	ACCOUNT_FROM: "environment" | "setup";
	/** The web setup's file; null when the environment configures everything or setup has stored nothing yet. */
	SETUP: StoredSetup | null;
	/** Whether the server may start normally; false until the web setup has done every step the environment left. */
	SETUP_COMPLETE: boolean;
	/**
	 * Whether any web address is known (APP_HOST or the setup file). Without one only localhost passes the host and
	 * CSRF checks; the start then needs APP_HOST unless setup runs and records the address it is opened at.
	 */
	HAS_ORIGIN: boolean;
	/** Values the environment gives for the setup screens without completing a step. */
	SETUP_PREFILL: {
		host: string | null;
		port: number | null;
		database: string | null;
		role: string | null;
		username: string | null;
	};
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
/** The start without any web address and without setup to record one. */
export const MISSING_APP_HOST = `APP_HOST: expected to be set, see ${INSTALLATION}`;

// Rejected since earlier releases (envcheck UNEXPECTED_ENV_VARS).
const REMOVED: Readonly<Record<string, string>> = {
	APP_BACKEND_PORT: "removed; use APP_PORT",
	HOST_UID: "removed; run the container as a dedicated user (--user)",
	HOST_GID: "removed; run the container as a dedicated user (--user)",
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

// A folder written with a trailing slash, as the Unraid form shows folders, names the same folder.
function folder(value: string): string {
	return value.replace(/(?<=.)\/+$/, "");
}

export type ReadSecretFile = (path: string) => string;

export const readSecretFile: ReadSecretFile = (path) => {
	if (!statSync(path).isFile()) throw new Error("not a file");
	return readFileSync(path, "utf8");
};

export type ParsedEnv = { env: Env; warnings: readonly string[] };

/** Parses the environment once; every problem is reported, each naming its variable. */
export function parseEnv(
	source: EnvSource,
	readFile: ReadSecretFile = readSecretFile,
	readSetup: (cacheDir: string) => StoredSetup | null = readStoredSetup,
): ParsedEnv {
	const problems: string[] = [];
	const warnings: string[] = [];
	const text = (name: string, fallback = "") => source[name] ?? fallback;
	// Django treats every non-empty value as true, "false" included.
	const flag = (name: string) => Boolean(source[name]);

	// A plain value wins over its _FILE variant, as in get_password_from_file. Unraid passes every template entry, an
	// empty one as NAME="", so an empty value counts as not set and an empty secret never becomes a password.
	const secret = (name: string, required: boolean): string => {
		const value = source[name];
		if (value) return value;
		const path = source[`${name}_FILE`];
		if (!path) {
			if (required) {
				problems.push(`${name}: expected ${name} or ${name}_FILE to be set and not empty, see ${INSTALLATION}`);
			}
			return "";
		}
		let content: string;
		try {
			content = readFile(path).trim();
		} catch {
			problems.push(`${name}_FILE: ${path} is not a readable file`);
			return "";
		}
		if (required && !content) problems.push(`${name}_FILE: ${path} is empty`);
		return content;
	};

	const number = (name: string, fallback: string): number => {
		const parsed = port.safeParse(text(name) || fallback);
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

	// Each value the web setup asks for can come from the environment instead, and then that step is skipped: the
	// application role's password (POSTGRES_PASSWORD) skips the database step, an account (APP_USERNAME with
	// APP_PASSWORD, or OIDC) the account step. With both the server starts as every install before the web setup did,
	// with all their requirements, and never reads the setup file. Empty values count as not set.
	const databaseFromEnvironment = Boolean(text("POSTGRES_PASSWORD") || text("POSTGRES_PASSWORD_FILE"));
	const accountName = text("APP_USERNAME");
	const accountFromEnvironment = Boolean(
		oidcIssuer || (accountName && (text("APP_PASSWORD") || text("APP_PASSWORD_FILE"))),
	);
	const byEnvironment = databaseFromEnvironment && accountFromEnvironment;
	const cacheDir = folder(rooted(text("APP_CACHE_DIR") || "/cache"));
	// The setup file is read in every mode: it holds the origins setup recorded and administrators added, which count
	// besides APP_HOST even when the environment gives everything else.
	let stored: StoredSetup | null = null;
	try {
		stored = readSetup(cacheDir);
	} catch (error) {
		const message = `${setupFilePath(cacheDir)}: ${error instanceof Error ? error.message : String(error)}`;
		// A folder the server cannot read yet is for setup's folder screen to repair; with everything in the
		// environment only its origins are missing.
		if (byEnvironment) warnings.push(`${message}; its web addresses are ignored`);
		else if (!(error instanceof SetupFileError && error.unreadable)) problems.push(message);
	}
	const storedDatabase = databaseFromEnvironment ? null : (stored?.database ?? null);
	const origins = [...text("APP_HOST").split(/\s+/).filter(Boolean), ...(stored?.origins ?? [])];
	// An APP_USERNAME without its password only pre-fills the setup's account step; with OIDC it is the password
	// fallback and needs its password, as before. An empty entry names no account (Unraid passes every template
	// entry, an empty one as NAME="").
	const username = accountFromEnvironment && accountName ? accountName : null;
	const passwordRequired = username !== null;

	const postgresPort = number("POSTGRES_PORT", "5432");
	// The container always starts: without a usable zone it runs on UTC and says so once. Unraid passes TZ to every
	// container itself, so the template has no entry that could override it with an empty value.
	const zone = text("TZ");
	let timeZone = "UTC";
	if (!zone) warnings.push("TZ: not set, using UTC");
	else if (!isTimeZone(zone)) warnings.push(`TZ: unknown time zone "${zone}", using UTC`);
	else timeZone = zone;

	const ytdlpUpdate = text("APP_AUTO_UPDATE_YTDLP").toLowerCase();

	const env: Env = {
		TZ: timeZone,
		DISABLE_STATIC_AUTH: staticAuthDisabled,
		DISABLE_CORS: flag("DISABLE_CORS"),
		APP_HOST: text("APP_HOST"),
		APP_PORT: number("APP_PORT", "8000"),
		APP_USERNAME: username,
		APP_PASSWORD: secret("APP_PASSWORD", passwordRequired),
		APP_MEDIA_DIR: folder(rooted(text("APP_MEDIA_DIR") || "/videos")),
		APP_AUDIOBOOKS_DIR: folder(rooted(text("APP_AUDIOBOOKS_DIR") || "/audiobooks")),
		APP_APP_DIR: folder(text("APP_APP_DIR") || "/app"),
		APP_CACHE_DIR: cacheDir,
		APP_START: text("APP_START") || randomUUID().replaceAll("-", ""),
		APP_LOGIN_AUTH_MODE: authMode === "local" ? "local" : "single",
		APP_OIDC_ISSUER: oidcIssuer,
		APP_OIDC_CLIENT_ID: oidcClientId,
		APP_OIDC_CLIENT_SECRET:
			oidcIssuer || oidcClientId || oidcRedirectUri ? secret("APP_OIDC_CLIENT_SECRET", false) : "",
		APP_OIDC_REDIRECT_URI: oidcRedirectUri,
		APP_OIDC_ADMIN_GROUP: text("APP_OIDC_ADMIN_GROUP").trim(),
		APP_AUTO_UPDATE_YTDLP: ytdlpUpdate === "release" || ytdlpUpdate === "nightly" ? ytdlpUpdate : null,
		// An empty entry counts as unset, as for the secrets.
		POSTGRES_HOST: storedDatabase?.host ?? (text("POSTGRES_HOST") || "postgres"),
		POSTGRES_PORT: storedDatabase?.port ?? postgresPort,
		POSTGRES_DB: storedDatabase?.database ?? (text("POSTGRES_DB") || "youtube_archivar"),
		POSTGRES_USER: storedDatabase?.username ?? (text("POSTGRES_USER") || "app"),
		POSTGRES_PASSWORD: databaseFromEnvironment ? secret("POSTGRES_PASSWORD", true) : (storedDatabase?.password ?? ""),
		FORWARDED_ALLOW_IPS: text("FORWARDED_ALLOW_IPS") || DEFAULT_FORWARDED_ALLOW_IPS,
		DATABASE_FROM: databaseFromEnvironment ? "environment" : "setup",
		ACCOUNT_FROM: accountFromEnvironment ? "environment" : "setup",
		SETUP: stored,
		// Each step is done by the environment or by setup. Whether the database the environment names exists is for
		// the setup step at the start to find out (probeApplicationDatabase).
		SETUP_COMPLETE:
			(databaseFromEnvironment || storedDatabase !== null) && (accountFromEnvironment || stored?.complete === true),
		HAS_ORIGIN: origins.length > 0,
		SETUP_PREFILL: {
			host: text("POSTGRES_HOST") || null,
			port: text("POSTGRES_PORT") ? postgresPort : null,
			database: text("POSTGRES_DB") || null,
			role: text("POSTGRES_USER") || null,
			username: accountName || null,
		},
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
