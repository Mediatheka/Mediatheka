import { randomBytes } from "node:crypto";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import postgres from "postgres";
import { beforeAll, describe, expect, it } from "vitest";
import { connectPostgres } from "../../shared/db/client.ts";
import { migrateAtStartup } from "../../shared/db/startup.ts";
import { writeStoredSetup } from "../../shared/lib/setup-file.ts";
import {
	type AdminLogin,
	DATABASE_MARK,
	DatabaseSetupError,
	probeApplicationDatabase,
	provisionDatabase,
	ROLE_MARK,
} from "./database.ts";
import { scramVerifier } from "./scram.ts";

// CI points this at its PostgreSQL 18 service as the bootstrap administrator (image.yml). Every role and database
// this file creates is named disposable_setup_… and dropped at the end.
const adminUrl = process.env.SERVER_TEST_POSTGRES_ADMIN_URL;
if (process.env.CI && !adminUrl) throw new Error("SERVER_TEST_POSTGRES_ADMIN_URL must be set in CI");
// Optional: a PostgreSQL server of another major version, to see setup refuse it. Setup only reads its version.
const otherVersionUrl = process.env.SERVER_TEST_POSTGRES_OTHER_VERSION_URL;

function loginFrom(url: string): AdminLogin {
	const parsed = new URL(url);
	return {
		host: parsed.hostname,
		port: Number(parsed.port || 5432),
		username: decodeURIComponent(parsed.username),
		// A server that trusts the login ignores the password; setup still needs one.
		password: decodeURIComponent(parsed.password) || "unused",
	};
}

describe("scramVerifier", () => {
	it("matches PostgreSQL's stored form for a known salt (RFC 7677 test vector inputs)", () => {
		const verifier = scramVerifier("pencil", Buffer.from("W22ZaJ0SNY7soEsUEjb6gQ==", "base64"), 4096);
		expect(verifier).toBe(
			"SCRAM-SHA-256$4096:W22ZaJ0SNY7soEsUEjb6gQ==$WG5d8oPm3OtcPnkdi4Uo7BkeZkBFzpcXkuLmtbsT4qY=:wfPLwcE6nTWhTAmQ7tl2KeoiWGPlZqQxSrmfPwDl2dU=",
		);
	});
});

describe.skipIf(!otherVersionUrl)("a PostgreSQL server of another major version", () => {
	it("is refused before anything changes", async () => {
		const login = loginFrom(otherVersionUrl ?? "");
		const error = await provisionDatabase(login, { migrate: async () => {}, log: () => {} }).catch((caught) => caught);
		expect(error).toBeInstanceOf(DatabaseSetupError);
		expect((error as Error).message).toMatch(
			/^YouTube Archivar needs PostgreSQL 18; the server at .* runs PostgreSQL \d+\.$/,
		);
	});
});

describe.skipIf(!adminUrl)("the database step on PostgreSQL 18", () => {
	const admin = loginFrom(adminUrl ?? "postgres://x@localhost/postgres");
	const suffix = randomBytes(4).toString("hex");
	const role = `disposable_setup_${suffix}`;
	const name = `disposable_setup_${suffix}`;
	const foreign = `disposable_setup_foreign_${suffix}`;
	const fromEnvironment = `disposable_setup_env_${suffix}`;
	const sql = postgres({ ...admin, database: "postgres", max: 1, onnotice: () => {} });
	const logs: string[] = [];
	const migrate = async (settings: Parameters<typeof connectPostgres>[0]) => {
		const database = connectPostgres(settings, { max: 1 });
		try {
			await migrateAtStartup(database);
		} finally {
			await database.close();
		}
	};
	const options = { role, database: name, migrate, log: (line: string) => logs.push(line) };

	// The returned function runs once after all tests of this block.
	beforeAll(() => async () => {
		for (const database of [name, foreign, fromEnvironment]) {
			await sql.unsafe(`DROP DATABASE IF EXISTS "${database}" WITH (FORCE)`);
		}
		for (const owner of [role, foreign, fromEnvironment]) await sql.unsafe(`DROP ROLE IF EXISTS "${owner}"`);
		await sql.end();
	});

	async function asRole(stored: { username: string; password: string; database: string }) {
		const client = postgres({
			host: admin.host,
			port: admin.port,
			database: stored.database,
			username: stored.username,
			password: stored.password,
			max: 1,
			onnotice: () => {},
		});
		try {
			return await client<{ value: string }[]>`
				SELECT string_agg(c.relname, ',' ORDER BY c.relname) AS value
				FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
				WHERE n.nspname = 'public' AND c.relkind = 'r'
			`;
		} finally {
			await client.end();
		}
	}

	it("refuses a wrong administrator password without repeating it", async () => {
		const wrong = { ...admin, password: `wrong-${suffix}-password` };
		const error = await provisionDatabase(wrong, options).catch((caught) => caught);
		expect(error).toBeInstanceOf(DatabaseSetupError);
		// A server that trusts every local login accepts any password; then there is nothing to refuse.
		if ((error as DatabaseSetupError).field === "password") {
			expect((error as Error).message).not.toContain(wrong.password);
		}
		await sql.unsafe(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
		await sql.unsafe(`DROP ROLE IF EXISTS "${role}"`);
	});

	it("reuses what a failed run created and finishes on the next", async () => {
		const failing = await provisionDatabase(admin, {
			...options,
			migrate: async () => {
				throw new Error("the container stopped");
			},
		}).catch((caught) => caught);
		expect(failing).toBeInstanceOf(DatabaseSetupError);
		const [left] = await sql`SELECT count(*)::int AS count FROM pg_roles WHERE rolname = ${role}`;
		expect(left?.count).toBe(1);

		logs.length = 0;
		const stored = await provisionDatabase(admin, options);
		expect(logs).toContain(`setup: reused the role ${role} from an earlier setup and gave it a new password`);
		expect(logs).toContain(`setup: reused the database ${name} from an earlier setup`);
		expect(stored).toMatchObject({ host: admin.host, port: admin.port, database: name, username: role });

		const [attributes] = await sql<
			{
				rolsuper: boolean;
				rolcreatedb: boolean;
				rolcreaterole: boolean;
				rolreplication: boolean;
				rolbypassrls: boolean;
				rolcanlogin: boolean;
				comment: string;
			}[]
		>`SELECT rolsuper, rolcreatedb, rolcreaterole, rolreplication, rolbypassrls, rolcanlogin,
				shobj_description(oid, 'pg_authid') AS comment FROM pg_roles WHERE rolname = ${role}`;
		expect(attributes).toEqual({
			rolsuper: false,
			rolcreatedb: false,
			rolcreaterole: false,
			rolreplication: false,
			rolbypassrls: false,
			rolcanlogin: true,
			comment: ROLE_MARK,
		});
		const [database] = await sql`
			SELECT pg_get_userbyid(datdba) AS owner, shobj_description(oid, 'pg_database') AS comment
			FROM pg_database WHERE datname = ${name}
		`;
		expect(database).toEqual({ owner: role, comment: DATABASE_MARK });
		const target = postgres({ ...admin, database: name, max: 1, onnotice: () => {} });
		try {
			const [trgm] = await target`SELECT count(*)::int AS count FROM pg_extension WHERE extname = 'pg_trgm'`;
			expect(trgm?.count).toBe(1);
		} finally {
			await target.end();
		}
		// The role signs in with the generated password and owns the migrated tables.
		const [tables] = await asRole(stored);
		expect(tables?.value.split(",")).toContain("app_user");

		// Another run resets the password: the stored one is the only valid one.
		const again = await provisionDatabase(admin, options);
		expect(again.password).not.toBe(stored.password);
		await expect(asRole(stored)).rejects.toThrow();
		await expect(asRole(again)).resolves.toBeDefined();
	});

	it("keeps the administrator password out of the log, the answer and the setup file", async () => {
		const stored = await provisionDatabase(admin, options);
		const cacheDir = await mkdtemp(join(tmpdir(), "setup-secret-"));
		try {
			await writeStoredSetup(cacheDir, { version: 1, complete: false, database: stored, origins: [] });
			const files = await readdir(join(cacheDir, "config"));
			const contents = await Promise.all(files.map((file) => readFile(join(cacheDir, "config", file), "utf8")));
			for (const text of [...contents, logs.join("\n"), JSON.stringify(stored)]) {
				expect(text).not.toContain(admin.password);
			}
		} finally {
			await rm(cacheDir, { recursive: true, force: true });
		}
	});

	it("refuses a database that holds data it did not create, and leaves it alone", async () => {
		await sql.unsafe(`CREATE DATABASE "${foreign}"`);
		const other = postgres({ ...admin, database: foreign, max: 1, onnotice: () => {} });
		try {
			await other.unsafe("CREATE TABLE precious (id int)");
		} finally {
			await other.end();
		}
		const error = await provisionDatabase(admin, { ...options, database: foreign }).catch((caught) => caught);
		expect(error).toBeInstanceOf(DatabaseSetupError);
		expect((error as Error).message).toContain(`A database named ${foreign} already exists`);
		const check = postgres({ ...admin, database: foreign, max: 1, onnotice: () => {} });
		try {
			const [row] = await check`SELECT count(*)::int AS count FROM pg_tables WHERE tablename = 'precious'`;
			expect(row?.count).toBe(1);
		} finally {
			await check.end();
		}
		await sql.unsafe(`DROP DATABASE "${foreign}" WITH (FORCE)`);
	});

	it("takes over an empty database of that name", async () => {
		await sql.unsafe(`CREATE DATABASE "${foreign}"`);
		const stored = await provisionDatabase(admin, { ...options, database: foreign });
		expect(stored.database).toBe(foreign);
		const [row] = await sql`SELECT pg_get_userbyid(datdba) AS owner FROM pg_database WHERE datname = ${foreign}`;
		expect(row?.owner).toBe(role);
		await sql.unsafe(`DROP DATABASE "${foreign}" WITH (FORCE)`);
	});

	it("refuses a role of that name it did not create", async () => {
		await sql.unsafe(`CREATE ROLE "${foreign}" LOGIN`);
		const error = await provisionDatabase(admin, { ...options, role: foreign }).catch((caught) => caught);
		expect(error).toBeInstanceOf(DatabaseSetupError);
		expect((error as Error).message).toContain(`A role named ${foreign} already exists`);
		await sql.unsafe(`DROP ROLE "${foreign}"`);
	});

	it("creates the role and database the environment names, with the environment's password", async () => {
		const settings = {
			POSTGRES_HOST: admin.host,
			POSTGRES_PORT: admin.port,
			POSTGRES_DB: fromEnvironment,
			POSTGRES_USER: fromEnvironment,
			POSTGRES_PASSWORD: `template-password-${suffix}`,
		};
		// What the start finds: the role cannot sign in yet, so setup shows its database screen.
		expect(await probeApplicationDatabase(settings)).toBe("missing");
		const stored = await provisionDatabase(admin, {
			...options,
			role: fromEnvironment,
			database: fromEnvironment,
			password: settings.POSTGRES_PASSWORD,
		});
		expect(stored.password).toBe(settings.POSTGRES_PASSWORD);
		const [tables] = await asRole(stored);
		expect(tables?.value.split(",")).toContain("app_user");
		// The next start finds a usable database and skips setup, as every environment install before.
		expect(await probeApplicationDatabase(settings)).toBe("ready");
		// Without pg_trgm the database is not usable yet.
		const target = postgres({ ...admin, database: fromEnvironment, max: 1, onnotice: () => {} });
		try {
			await target.unsafe("DROP EXTENSION pg_trgm CASCADE");
		} finally {
			await target.end();
		}
		expect(await probeApplicationDatabase(settings)).toBe("missing");
		await sql.unsafe(`DROP DATABASE "${fromEnvironment}" WITH (FORCE)`);
		await sql.unsafe(`DROP ROLE "${fromEnvironment}"`);
	});

	it("uses a hand-made role and its database when they sign in with the environment's password", async () => {
		const password = `hand-made-${suffix}`;
		await sql.unsafe(`CREATE ROLE "${fromEnvironment}" LOGIN PASSWORD '${password}'`);
		await sql.unsafe(`CREATE DATABASE "${fromEnvironment}" OWNER "${fromEnvironment}"`);
		const wrong = await provisionDatabase(admin, {
			...options,
			role: fromEnvironment,
			database: fromEnvironment,
			password: "not-the-password",
		}).catch((caught) => caught);
		// A server that trusts every local login accepts any password; then the role signs in anyway.
		if (wrong instanceof DatabaseSetupError) expect(wrong.message).toContain("does not sign in with POSTGRES_PASSWORD");
		const stored = await provisionDatabase(admin, {
			...options,
			role: fromEnvironment,
			database: fromEnvironment,
			password,
		});
		expect(stored.password).toBe(password);
		const [row] = await sql`
			SELECT shobj_description(oid, 'pg_authid') AS comment FROM pg_roles WHERE rolname = ${fromEnvironment}
		`;
		// Setup leaves what it did not create unmarked.
		expect(row?.comment).toBeNull();
		expect(
			await probeApplicationDatabase({
				POSTGRES_HOST: admin.host,
				POSTGRES_PORT: admin.port,
				POSTGRES_DB: fromEnvironment,
				POSTGRES_USER: fromEnvironment,
				POSTGRES_PASSWORD: password,
			}),
		).toBe("ready");
	});

	it("names an unreachable server", async () => {
		const error = await provisionDatabase({ ...admin, host: "127.0.0.1", port: 1 }, options).catch((caught) => caught);
		expect(error).toBeInstanceOf(DatabaseSetupError);
		expect((error as DatabaseSetupError).field).toBe("host");
		expect((error as Error).message).toMatch(/^Cannot reach PostgreSQL at 127\.0\.0\.1:1/);
	});
});
