import { describe, expect, it } from "vitest";
import { EnvError, parseEnv, type ReadSecretFile } from "./env.ts";
import { SetupFileError, type StoredSetup } from "./setup-file.ts";

// An install configured by its environment, as every install before the web setup.
const REQUIRED = {
	APP_HOST: "http://localhost:8000",
	APP_USERNAME: "admin",
	APP_PASSWORD: "app-secret",
	POSTGRES_HOST: "postgres",
	POSTGRES_PASSWORD: "db-secret",
};

const noFiles: ReadSecretFile = (path) => {
	throw new Error(`unexpected read of ${path}`);
};

const noSetup = (cacheDir: string): StoredSetup | null => {
	throw new Error(`unexpected read of the setup file in ${cacheDir}`);
};

function problems(
	source: Record<string, string>,
	readFile: ReadSecretFile = noFiles,
	readSetup: (cacheDir: string) => StoredSetup | null = noSetup,
): readonly string[] {
	try {
		parseEnv(source, readFile, readSetup);
	} catch (error) {
		if (error instanceof EnvError) return error.problems;
		throw error;
	}
	return [];
}

describe("parseEnv", () => {
	it("applies Django's defaults under the existing names", () => {
		const env = parseEnv(REQUIRED, noFiles).env;
		expect(env).toMatchObject({
			TZ: "UTC",
			DISABLE_STATIC_AUTH: false,
			DISABLE_CORS: false,
			APP_HOST: "http://localhost:8000",
			APP_PORT: 8000,
			APP_USERNAME: "admin",
			APP_PASSWORD: "app-secret",
			APP_MEDIA_DIR: "/videos",
			APP_APP_DIR: "/app",
			APP_CACHE_DIR: "/cache",
			APP_AUDIOBOOKS_DIR: "/audiobooks",
			APP_LOGIN_AUTH_MODE: "single",
			APP_OIDC_ISSUER: "",
			APP_OIDC_CLIENT_SECRET: "",
			APP_AUTO_UPDATE_YTDLP: null,
			POSTGRES_HOST: "postgres",
			POSTGRES_PORT: 5432,
			POSTGRES_DB: "youtube_archivar",
			POSTGRES_USER: "app",
			POSTGRES_PASSWORD: "db-secret",
			FORWARDED_ALLOW_IPS: "127.0.0.1",
		});
		expect(env.APP_START).toMatch(/^[0-9a-f]{32}$/);
		expect(Object.isFrozen(env)).toBe(true);
	});

	it("reads every variable of the contract", () => {
		const env = parseEnv(
			{
				...REQUIRED,
				TZ: "Europe/Berlin",
				DISABLE_STATIC_AUTH: "1",
				DISABLE_CORS: "false",
				APP_PORT: "9000",
				APP_MEDIA_DIR: "media",
				APP_APP_DIR: "/srv/app",
				APP_CACHE_DIR: "cache",
				APP_START: "abc",
				APP_LOGIN_AUTH_MODE: "Local",
				APP_AUTO_UPDATE_YTDLP: "Nightly",
				POSTGRES_HOST: "db",
				POSTGRES_PORT: "5433",
				POSTGRES_DB: "archive",
				POSTGRES_USER: "archivar",
				FORWARDED_ALLOW_IPS: "10.0.0.0/8, 172.17.0.1",
			},
			noFiles,
		).env;
		expect(env).toMatchObject({
			TZ: "Europe/Berlin",
			DISABLE_STATIC_AUTH: true,
			// Django reads any non-empty value as true.
			DISABLE_CORS: true,
			APP_PORT: 9000,
			APP_MEDIA_DIR: "/media",
			APP_APP_DIR: "/srv/app",
			APP_CACHE_DIR: "/cache",
			APP_START: "abc",
			APP_LOGIN_AUTH_MODE: "local",
			APP_AUTO_UPDATE_YTDLP: "nightly",
			POSTGRES_HOST: "db",
			POSTGRES_PORT: 5433,
			POSTGRES_DB: "archive",
			POSTGRES_USER: "archivar",
			FORWARDED_ALLOW_IPS: "10.0.0.0/8, 172.17.0.1",
		});
	});

	it("reads the folders with a trailing slash as the same folders", () => {
		const read: string[] = [];
		const { env } = parseEnv(
			{ ...REQUIRED, APP_MEDIA_DIR: "/videos/", APP_CACHE_DIR: "/cache//", APP_APP_DIR: "/app/" },
			noFiles,
			(cacheDir) => {
				read.push(cacheDir);
				return null;
			},
		);
		expect(env).toMatchObject({ APP_MEDIA_DIR: "/videos", APP_CACHE_DIR: "/cache", APP_APP_DIR: "/app" });
		expect(read).toEqual(["/cache"]);
		expect(parseEnv({ ...REQUIRED, APP_MEDIA_DIR: "/" }, noFiles, () => null).env.APP_MEDIA_DIR).toBe("/");
	});

	it("knows whether any web address is set, from APP_HOST or the setup file", () => {
		const source: Record<string, string> = { ...REQUIRED, APP_HOST: "" };
		// The start then needs APP_HOST unless setup runs to record the address (index.ts).
		expect(parseEnv(source, noFiles, () => null).env.HAS_ORIGIN).toBe(false);
		const recorded = { version: 1 as const, complete: false, database: null, origins: ["http://192.168.1.10:8000"] };
		const { env } = parseEnv(source, noFiles, () => recorded);
		expect(env).toMatchObject({ HAS_ORIGIN: true, SETUP_COMPLETE: true });
		expect(env.SETUP?.origins).toEqual(["http://192.168.1.10:8000"]);
	});

	it("starts on UTC with a warning when TZ is missing, empty or unknown", () => {
		for (const [zone, warning] of [
			[undefined, "TZ: not set, using UTC"],
			["", "TZ: not set, using UTC"],
			["Mars/Olympus", 'TZ: unknown time zone "Mars/Olympus", using UTC'],
		] as const) {
			const source: Record<string, string> = { ...REQUIRED };
			if (zone !== undefined) source.TZ = zone;
			const { env, warnings } = parseEnv(source, noFiles, () => null);
			expect(env.TZ).toBe("UTC");
			expect(env.SUBPROCESS_ENV.TZ).toBe("UTC");
			expect(warnings).toEqual([warning]);
		}
		expect(parseEnv({ ...REQUIRED, TZ: "Europe/Berlin" }, noFiles, () => null).warnings).toEqual([]);
	});

	it.each(["APP_USERNAME", "APP_PASSWORD"])("leaves the account to setup without %s", (name) => {
		const source: Record<string, string> = { ...REQUIRED };
		delete source[name];
		const { env } = parseEnv(source, noFiles, () => null);
		expect(env).toMatchObject({
			DATABASE_FROM: "environment",
			ACCOUNT_FROM: "setup",
			SETUP_COMPLETE: false,
			APP_USERNAME: null,
			POSTGRES_PASSWORD: "db-secret",
		});
		// A name without its password pre-fills the account screen.
		expect(env.SETUP_PREFILL.username).toBe(name === "APP_PASSWORD" ? "admin" : null);
	});

	it("leaves the database to setup without POSTGRES_PASSWORD and pre-fills what is given", () => {
		const source: Record<string, string> = { ...REQUIRED, POSTGRES_PORT: "5433", POSTGRES_DB: "archive" };
		delete source.POSTGRES_PASSWORD;
		const { env } = parseEnv(source, noFiles, () => null);
		expect(env).toMatchObject({
			DATABASE_FROM: "setup",
			ACCOUNT_FROM: "environment",
			SETUP_COMPLETE: false,
			POSTGRES_PASSWORD: "",
			SETUP_PREFILL: { host: "postgres", port: 5433, database: "archive", role: null, username: "admin" },
		});
	});

	it("reads secrets from their _FILE variants, trimmed", () => {
		const files: Record<string, string> = { "/run/secrets/app": "from-file\n", "/run/secrets/db": " db-file " };
		const env = parseEnv(
			{
				APP_HOST: "h",
				APP_USERNAME: "admin",
				APP_PASSWORD_FILE: "/run/secrets/app",
				POSTGRES_PASSWORD_FILE: "/run/secrets/db",
			},
			(path) => files[path] ?? "",
		).env;
		expect(env.APP_PASSWORD).toBe("from-file");
		expect(env.POSTGRES_PASSWORD).toBe("db-file");
	});

	it("prefers the plain value over its _FILE variant", () => {
		const env = parseEnv({ ...REQUIRED, APP_PASSWORD_FILE: "/run/secrets/app" }, noFiles).env;
		expect(env.APP_PASSWORD).toBe("app-secret");
	});

	it("names a _FILE variable whose file cannot be read", () => {
		const source: Record<string, string> = { ...REQUIRED, POSTGRES_PASSWORD_FILE: "/missing" };
		delete source.POSTGRES_PASSWORD;
		expect(problems(source)).toEqual(["POSTGRES_PASSWORD_FILE: /missing is not a readable file"]);
	});

	it.each(["APP_LDAP", "APP_ENABLE_AUTH_PROXY"])("rejects the retired switch %s by name", (name) => {
		const found = problems({ ...REQUIRED, [name]: "x" });
		expect(found).toHaveLength(1);
		expect(found[0]).toMatch(new RegExp(`^${name}: LDAP and forward-auth sign-in were removed`));
	});

	it("ignores retired switches that are set but empty, as envcheck does", () => {
		expect(problems({ ...REQUIRED, APP_LDAP: "", APP_ENABLE_AUTH_PROXY: "" })).toEqual([]);
	});

	it("warns about leftover LDAP and forward-auth settings by name", () => {
		const { warnings } = parseEnv(
			{
				...REQUIRED,
				APP_LDAP_SERVER_URI: "ldap://ldap.example.com",
				APP_LDAP_BIND_PASSWORD: "x",
				APP_AUTH_PROXY_USERNAME_HEADER: "HTTP_REMOTE_USER",
				APP_AUTH_PROXY_LOGOUT_URL: "",
				TZ: "UTC",
			},
			noFiles,
		);
		expect(warnings).toEqual([
			"APP_AUTH_PROXY_USERNAME_HEADER: ignored, LDAP and forward-auth sign-in were removed",
			"APP_LDAP_BIND_PASSWORD: ignored, LDAP and forward-auth sign-in were removed",
			"APP_LDAP_SERVER_URI: ignored, LDAP and forward-auth sign-in were removed",
		]);
	});

	it.each(["ldap", "LDAP_local", "forwardauth"])("rejects APP_LOGIN_AUTH_MODE=%s", (mode) => {
		const found = problems({ ...REQUIRED, APP_LOGIN_AUTH_MODE: mode });
		expect(found).toHaveLength(1);
		expect(found[0]).toMatch(/^APP_LOGIN_AUTH_MODE: /);
	});

	it.each([
		["", "single"],
		["single", "single"],
		["local", "local"],
		["LOCAL", "local"],
		// Django falls back to the default for unknown modes.
		["other", "single"],
	])("accepts APP_LOGIN_AUTH_MODE=%j as %s", (mode, expected) => {
		expect(parseEnv({ ...REQUIRED, APP_LOGIN_AUTH_MODE: mode }, noFiles).env.APP_LOGIN_AUTH_MODE).toBe(expected);
	});

	it.each(["APP_BACKEND_PORT", "HOST_UID", "HOST_GID"])("rejects the removed %s", (name) => {
		expect(problems({ ...REQUIRED, [name]: "1" })[0]).toMatch(new RegExp(`^${name}: unexpected variable`));
	});

	it("ignores ENABLE_CAST like any unknown variable, since Cast is always on", () => {
		expect(problems({ ...REQUIRED, ENABLE_CAST: "1" })).toEqual([]);
	});

	// Unraid passes every template entry, an empty one as NAME="", so an empty secret counts as not set.
	describe.each([
		["APP_PASSWORD", true],
		// Without it setup asks for the database.
		["POSTGRES_PASSWORD", false],
		["APP_OIDC_CLIENT_SECRET", false],
	] as const)("an empty %s", (name, required) => {
		const oidc = { APP_OIDC_ISSUER: "https://id.example.com/", APP_OIDC_CLIENT_ID: "client" };
		const base = { ...REQUIRED, ...oidc };

		it("falls through to its _FILE variant", () => {
			const read: ReadSecretFile = (path) => {
				expect(path).toBe("/run/secrets/value");
				return "from-file\n";
			};
			const { env } = parseEnv({ ...base, [name]: "", [`${name}_FILE`]: "/run/secrets/value" }, read);
			expect(env[name]).toBe("from-file");
		});

		it(required ? "stops the start when its _FILE variant is empty too" : "stays empty without a file", () => {
			const source = { ...base, [name]: "", [`${name}_FILE`]: "" };
			if (required) {
				expect(problems(source)).toEqual([
					expect.stringMatching(new RegExp(`^${name}: expected ${name} or ${name}_FILE`)),
				]);
			} else {
				expect(parseEnv(source, noFiles, () => null).env[name]).toBe("");
			}
		});

		it(required ? "stops the start without a _FILE variant" : "stays empty without a _FILE variant", () => {
			const source = { ...base, [name]: "" };
			if (required) expect(problems(source)).toEqual([expect.stringMatching(new RegExp(`^${name}: `))]);
			else expect(parseEnv(source, noFiles, () => null).env[name]).toBe("");
		});
	});

	it("stops the start when a required secret file is empty", () => {
		expect(problems({ ...REQUIRED, APP_PASSWORD: "", APP_PASSWORD_FILE: "/run/secrets/app" }, () => " \n")).toEqual([
			"APP_PASSWORD_FILE: /run/secrets/app is empty",
		]);
	});

	it("falls back to the postgres host for an empty POSTGRES_HOST", () => {
		expect(parseEnv({ ...REQUIRED, POSTGRES_HOST: "" }, noFiles).env.POSTGRES_HOST).toBe("postgres");
	});

	it("needs no APP_USERNAME with OIDC and reads the client secret", () => {
		const source: Record<string, string> = {
			...REQUIRED,
			APP_OIDC_ISSUER: "https://id.example.com/application/o/archivar/",
			APP_OIDC_CLIENT_ID: "client",
			APP_OIDC_CLIENT_SECRET_FILE: "/run/secrets/oidc",
			APP_OIDC_REDIRECT_URI: "https://archivar.example.com/api/user/oidc/callback/",
			APP_OIDC_ADMIN_GROUP: " admins ",
		};
		delete source.APP_USERNAME;
		const { env } = parseEnv(source, () => "oidc-secret\n");
		expect(env).toMatchObject({
			APP_USERNAME: null,
			APP_OIDC_CLIENT_ID: "client",
			APP_OIDC_CLIENT_SECRET: "oidc-secret",
			APP_OIDC_ADMIN_GROUP: "admins",
		});
	});

	it("rejects DISABLE_STATIC_AUTH together with OIDC", () => {
		const found = problems({ ...REQUIRED, APP_OIDC_ISSUER: "https://id.example.com/", DISABLE_STATIC_AUTH: "1" });
		expect(found).toEqual([expect.stringMatching(/^DISABLE_STATIC_AUTH: cannot be combined with APP_OIDC_ISSUER/)]);
	});

	it.each([
		["APP_PORT", "http"],
		["POSTGRES_PORT", "0"],
	])("names invalid %s", (name, value) => {
		expect(problems({ ...REQUIRED, [name]: value })).toEqual([expect.stringMatching(new RegExp(`^${name}: `))]);
	});

	it("reports every problem at once", () => {
		const { APP_HOST: _, ...withoutHost } = REQUIRED;
		expect(problems({ ...withoutHost, APP_LDAP: "1", POSTGRES_PORT: "0", APP_PORT: "http" })).toHaveLength(3);
	});

	it("keeps an install configured by the environment as it was, with a broken setup file only a warning", () => {
		const { env, warnings } = parseEnv({ ...REQUIRED, TZ: "UTC" }, noFiles, noSetup);
		expect(warnings).toEqual([expect.stringMatching(/setup\.json: .*; its web addresses are ignored$/)]);
		expect(env).toMatchObject({
			DATABASE_FROM: "environment",
			ACCOUNT_FROM: "environment",
			SETUP: null,
			SETUP_COMPLETE: true,
		});
	});
});

describe("parseEnv without database variables", () => {
	const STORED: StoredSetup = {
		version: 1,
		complete: true,
		database: {
			host: "db.example.com",
			port: 5433,
			database: "youtube_archivar",
			username: "youtube_archivar",
			password: "generated",
		},
		origins: ["http://192.168.1.10:8000"],
	};
	const stored =
		(setup: StoredSetup | null) =>
		(cacheDir: string): StoredSetup | null => {
			expect(cacheDir).toBe("/cache");
			return setup;
		};

	it("runs the setup when nothing is stored, needing no other variable", () => {
		const { env } = parseEnv({}, noFiles, stored(null));
		expect(env).toMatchObject({
			DATABASE_FROM: "setup",
			ACCOUNT_FROM: "setup",
			SETUP: null,
			SETUP_COMPLETE: false,
			APP_HOST: "",
			APP_USERNAME: null,
			APP_PASSWORD: "",
			POSTGRES_PASSWORD: "",
			TZ: "UTC",
		});
	});

	it("connects with the stored application role once setup is complete", () => {
		const { env } = parseEnv({ TZ: "Europe/Berlin" }, noFiles, stored(STORED));
		expect(env).toMatchObject({
			DATABASE_FROM: "setup",
			ACCOUNT_FROM: "setup",
			SETUP_COMPLETE: true,
			POSTGRES_HOST: "db.example.com",
			POSTGRES_PORT: 5433,
			POSTGRES_DB: "youtube_archivar",
			POSTGRES_USER: "youtube_archivar",
			POSTGRES_PASSWORD: "generated",
			APP_USERNAME: null,
		});
		expect(env.SETUP?.origins).toEqual(["http://192.168.1.10:8000"]);
	});

	it("resumes the setup when the first administrator is still missing", () => {
		const { env } = parseEnv({}, noFiles, stored({ ...STORED, complete: false }));
		expect(env.SETUP_COMPLETE).toBe(false);
		expect(env.POSTGRES_USER).toBe("youtube_archivar");
	});

	it("treats an empty APP_USERNAME as no account, and a name without its password as a pre-fill", () => {
		expect(parseEnv({ APP_USERNAME: "" }, noFiles, stored(STORED)).env.APP_USERNAME).toBeNull();
		const { env } = parseEnv({ APP_USERNAME: "admin" }, noFiles, stored(null));
		expect(env).toMatchObject({ APP_USERNAME: null, ACCOUNT_FROM: "setup", SETUP_PREFILL: { username: "admin" } });
	});

	it("skips the account step for an account in the environment, and needs no stored account then", () => {
		const { env } = parseEnv(
			{ APP_USERNAME: "admin", APP_PASSWORD: "app-secret" },
			noFiles,
			stored({ ...STORED, complete: false }),
		);
		expect(env).toMatchObject({ ACCOUNT_FROM: "environment", APP_USERNAME: "admin", SETUP_COMPLETE: true });
		expect(parseEnv({ APP_USERNAME: "admin", APP_PASSWORD: "x" }, noFiles, stored(null)).env.SETUP_COMPLETE).toBe(
			false,
		);
	});

	it("needs no stored database when the environment gives it, and ignores a stored one then", () => {
		const { env } = parseEnv(
			{ POSTGRES_HOST: "db", POSTGRES_PASSWORD: "db-secret" },
			noFiles,
			stored({ ...STORED, database: null }),
		);
		expect(env).toMatchObject({ DATABASE_FROM: "environment", SETUP_COMPLETE: true, POSTGRES_HOST: "db" });
		const both = parseEnv({ POSTGRES_PASSWORD: "db-secret" }, noFiles, stored(STORED)).env;
		expect(both).toMatchObject({ POSTGRES_HOST: "postgres", POSTGRES_USER: "app", POSTGRES_PASSWORD: "db-secret" });
	});

	it("leaves a setup file it may not read to setup's folder screen instead of stopping the start", () => {
		const denied = () => {
			throw new SetupFileError("cannot read the setup file (EACCES)", true);
		};
		const { env } = parseEnv({}, noFiles, denied);
		expect(env).toMatchObject({ SETUP: null, SETUP_COMPLETE: false });
	});

	it("names a setup file it cannot use", () => {
		const broken = () => {
			throw new Error("the setup file is not valid JSON");
		};
		expect(problems({}, noFiles, broken)).toEqual(["/cache/config/setup.json: the setup file is not valid JSON"]);
	});

	it("counts empty database variables as not set", () => {
		const { env } = parseEnv(
			{ POSTGRES_HOST: "", POSTGRES_PORT: "", POSTGRES_DB: "", POSTGRES_USER: "", POSTGRES_PASSWORD: "" },
			noFiles,
			stored(null),
		);
		expect(env).toMatchObject({
			DATABASE_FROM: "setup",
			SETUP_PREFILL: { host: null, port: null, database: null, role: null, username: null },
		});
	});
});
