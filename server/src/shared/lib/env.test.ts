import { describe, expect, it } from "vitest";
import { EnvError, parseEnv, type ReadSecretFile } from "./env.ts";

const REQUIRED = {
	APP_HOST: "http://localhost:8000",
	APP_USERNAME: "admin",
	APP_PASSWORD: "app-secret",
	POSTGRES_PASSWORD: "db-secret",
};

const noFiles: ReadSecretFile = (path) => {
	throw new Error(`unexpected read of ${path}`);
};

function problems(source: Record<string, string>, readFile: ReadSecretFile = noFiles): readonly string[] {
	try {
		parseEnv(source, readFile);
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
			APP_MEDIA_DIR: "/youtube",
			APP_APP_DIR: "/app",
			APP_CACHE_DIR: "/cache",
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

	it.each(["APP_HOST", "APP_USERNAME", "APP_PASSWORD", "POSTGRES_PASSWORD"])("names missing %s", (name) => {
		const source: Record<string, string> = { ...REQUIRED };
		delete source[name];
		const found = problems(source);
		expect(found).toHaveLength(1);
		expect(found[0]).toMatch(new RegExp(`^${name}: expected`));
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

	it.each(["ENABLE_CAST", "APP_BACKEND_PORT", "HOST_UID", "HOST_GID"])("rejects the removed %s", (name) => {
		expect(problems({ ...REQUIRED, [name]: "1" })[0]).toMatch(new RegExp(`^${name}: unexpected variable`));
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
		["TZ", "Mars/Olympus"],
	])("names invalid %s", (name, value) => {
		expect(problems({ ...REQUIRED, [name]: value })).toEqual([expect.stringMatching(new RegExp(`^${name}: `))]);
	});

	it("reports every problem at once", () => {
		expect(problems({ APP_LDAP: "1" })).toHaveLength(5);
	});
});
