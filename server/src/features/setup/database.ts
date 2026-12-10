import { randomBytes } from "node:crypto";
import postgres from "postgres";
import type { PostgresSettings } from "../../shared/db/client.ts";
import type { StoredDatabase } from "../../shared/lib/setup-file.ts";
import { scramVerifier } from "./scram.ts";

// The database step of the web setup: with the PostgreSQL administrator's login, typed once and never stored, it
// creates the restricted application role, the database it owns and pg_trgm, then migrates as that role. Each run
// can repeat after a failure: what an earlier run of this setup created is reused, anything else is refused.

export const APP_ROLE = "youtube_archivar";
export const APP_DATABASE = "youtube_archivar";
const REQUIRED_MAJOR = 18;
// Comments mark what setup created, so a later run reuses it and never takes over a stranger's role or data.
export const ROLE_MARK = "youtube-archivar application role, created by the web setup";
export const DATABASE_MARK = "youtube-archivar database, created by the web setup";
const NAME = /^[a-z_][a-z0-9_]{0,62}$/;

export type AdminLogin = { host: string; port: number; username: string; password: string };

export type DatabaseField = "host" | "port" | "username" | "password";

export class DatabaseSetupError extends Error {
	readonly field: DatabaseField | null;

	constructor(message: string, field: DatabaseField | null = null) {
		super(message);
		this.name = "DatabaseSetupError";
		this.field = field;
	}
}

export type ProvisionOptions = {
	/** Role and database names: POSTGRES_USER and POSTGRES_DB from the environment, or the defaults. */
	role?: string;
	database?: string;
	/** The role's password from the environment (POSTGRES_PASSWORD); without it setup generates one. */
	password?: string;
	/** Applies the migrations as the new role. */
	migrate: (settings: PostgresSettings) => Promise<void>;
	log?: (line: string) => void;
	/** Seconds to wait for a connection. */
	connectTimeout?: number;
};

/** An identifier in double quotes; the names are validated too, this is the second guard. */
export function quoteIdentifier(name: string): string {
	return `"${name.replaceAll('"', '""')}"`;
}

function quoteLiteral(value: string): string {
	return `'${value.replaceAll("'", "''")}'`;
}

function code(error: unknown): string | undefined {
	return error instanceof Error && "code" in error && typeof error.code === "string" ? error.code : undefined;
}

const UNREACHABLE = new Set(["ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN", "ETIMEDOUT", "EHOSTUNREACH", "ENETUNREACH"]);

/**
 * A message for the setup screen. PostgreSQL never repeats a password, but every secret of this run is removed
 * anyway before a message leaves this module.
 */
function explain(error: unknown, admin: AdminLogin, secrets: readonly string[]): DatabaseSetupError {
	if (error instanceof DatabaseSetupError) return error;
	const scrub = (text: string) =>
		secrets.filter((secret) => secret.length > 0).reduce((result, secret) => result.replaceAll(secret, "***"), text);
	const where = `${admin.host}:${admin.port}`;
	const errorCode = code(error);
	if (errorCode && UNREACHABLE.has(errorCode)) {
		return new DatabaseSetupError(
			`Cannot reach PostgreSQL at ${where} (${errorCode}). Check the host and port.`,
			"host",
		);
	}
	if (errorCode === "CONNECT_TIMEOUT") {
		return new DatabaseSetupError(`PostgreSQL at ${where} did not answer in time. Check the host and port.`, "host");
	}
	if (errorCode === "28P01" || errorCode === "28000") {
		return new DatabaseSetupError(
			"PostgreSQL refused the administrator name or password. Check both and try again.",
			"password",
		);
	}
	if (errorCode === "42501") {
		return new DatabaseSetupError(
			`The administrator login may not do this: ${scrub(error instanceof Error ? error.message : "")}. Use the PostgreSQL superuser, for example postgres.`,
			"username",
		);
	}
	const message = error instanceof Error ? error.message : String(error);
	return new DatabaseSetupError(`PostgreSQL refused the setup: ${scrub(message)}`);
}

type Sql = postgres.Sql;

function connect(admin: AdminLogin, database: string, timeout: number): Sql {
	return postgres({
		host: admin.host,
		port: admin.port,
		database,
		username: admin.username,
		password: admin.password,
		max: 1,
		connect_timeout: timeout,
		onnotice: () => {},
		// Statements carry no parameters, and the driver must not keep statement text around.
		prepare: false,
	});
}

async function requirePostgres18(sql: Sql, where: string): Promise<void> {
	const [row] = await sql<{ server_version_num: string }[]>`SHOW server_version_num`;
	const major = Math.floor(Number(row?.server_version_num) / 10_000);
	if (major !== REQUIRED_MAJOR) {
		throw new DatabaseSetupError(
			`YouTube Archivar needs PostgreSQL ${REQUIRED_MAJOR}; the server at ${where} runs PostgreSQL ${major}.`,
			"host",
		);
	}
}

async function requirePrivileges(sql: Sql): Promise<boolean> {
	const [row] = await sql<{ rolsuper: boolean; rolcreaterole: boolean; rolcreatedb: boolean }[]>`
		SELECT rolsuper, rolcreaterole, rolcreatedb FROM pg_roles WHERE rolname = current_user
	`;
	if (row?.rolsuper) return true;
	if (row?.rolcreaterole && row.rolcreatedb) return false;
	throw new DatabaseSetupError(
		"This login cannot create roles and databases. Use the PostgreSQL superuser, for example postgres.",
		"username",
	);
}

/** Counts what lives in a database apart from PostgreSQL's own schemas and extension members. */
async function userObjects(sql: Sql): Promise<number> {
	const [row] = await sql<{ count: string }[]>`
		SELECT count(*) AS count
		FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
		WHERE n.nspname NOT IN ('pg_catalog', 'information_schema')
			AND n.nspname NOT LIKE 'pg\_toast%' AND n.nspname NOT LIKE 'pg\_temp%'
			AND c.relkind IN ('r', 'p', 'v', 'm', 'S', 'f')
			AND NOT EXISTS (
				SELECT 1 FROM pg_depend d
				WHERE d.classid = 'pg_class'::regclass AND d.objid = c.oid AND d.deptype = 'e'
			)
	`;
	return Number(row?.count ?? 0);
}

/**
 * Creates or reuses the application role, its database and pg_trgm, then migrates as the role. Returns the role's
 * connection for the setup file; the administrator's password goes nowhere.
 */
export async function provisionDatabase(admin: AdminLogin, options: ProvisionOptions): Promise<StoredDatabase> {
	const role = options.role ?? APP_ROLE;
	const name = options.database ?? APP_DATABASE;
	if (!NAME.test(role)) {
		throw new DatabaseSetupError(
			`Setup can create the role "${role}" only with a name of lower-case letters, digits and _ (POSTGRES_USER).`,
		);
	}
	if (!NAME.test(name)) {
		throw new DatabaseSetupError(
			`Setup can create the database "${name}" only with a name of lower-case letters, digits and _ (POSTGRES_DB).`,
		);
	}
	const log = options.log ?? ((line: string) => console.log(line));
	const timeout = options.connectTimeout ?? 10;
	const where = `${admin.host}:${admin.port}`;
	// URL-safe Base64 of 32 random bytes: printable ASCII, so the SCRAM verifier needs no SASLprep. A password from
	// the environment outside printable ASCII goes as is and PostgreSQL prepares it.
	const password = options.password ?? randomBytes(32).toString("base64url");
	const verifier = /^[\x21-\x7e]+$/.test(password) ? scramVerifier(password) : password;
	const secrets = [admin.password, password, verifier];
	const roleId = quoteIdentifier(role);
	const databaseId = quoteIdentifier(name);

	const maintenance = connect(admin, "postgres", timeout);
	let foreign = false;
	try {
		await requirePostgres18(maintenance, where);
		const superuser = await requirePrivileges(maintenance);
		log(`setup: connected to PostgreSQL ${REQUIRED_MAJOR} at ${where} as ${admin.username}`);

		const [existingRole] = await maintenance<{ comment: string | null }[]>`
			SELECT shobj_description(oid, 'pg_authid') AS comment FROM pg_roles WHERE rolname = ${role}
		`;
		const attributes = "LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS INHERIT";
		if (!existingRole) {
			await maintenance.unsafe(`CREATE ROLE ${roleId} WITH ${attributes} PASSWORD ${quoteLiteral(verifier)}`);
			await maintenance.unsafe(`COMMENT ON ROLE ${roleId} IS ${quoteLiteral(ROLE_MARK)}`);
			log(`setup: created the role ${role}`);
		} else if (existingRole.comment === ROLE_MARK) {
			await maintenance.unsafe(`ALTER ROLE ${roleId} WITH ${attributes} PASSWORD ${quoteLiteral(verifier)}`);
			log(`setup: reused the role ${role} from an earlier setup and gave it a new password`);
		} else if (options.password !== undefined && (await signsIn(admin, role, password, timeout))) {
			// The role the environment names, made by hand: it signs in with POSTGRES_PASSWORD, so setup uses it as it is.
			log(`setup: using the existing role ${role}, which signs in with POSTGRES_PASSWORD`);
		} else {
			throw new DatabaseSetupError(
				options.password === undefined
					? `A role named ${role} already exists on this server and was not created by this setup. Setup does not change it: remove it, or install with environment variables instead.`
					: `A role named ${role} already exists on this server and does not sign in with POSTGRES_PASSWORD. Setup does not change it: correct POSTGRES_PASSWORD in the container settings, or remove the role.`,
			);
		}
		// A non-superuser administrator needs to act as the role to hand it a database (PostgreSQL 16 and later).
		if (!superuser) await maintenance.unsafe(`GRANT ${roleId} TO CURRENT_USER WITH INHERIT FALSE, SET TRUE`);

		const [existingDatabase] = await maintenance<{ owner: string; comment: string | null }[]>`
			SELECT pg_get_userbyid(datdba) AS owner, shobj_description(oid, 'pg_database') AS comment
			FROM pg_database WHERE datname = ${name}
		`;
		if (!existingDatabase) {
			await maintenance.unsafe(`CREATE DATABASE ${databaseId} OWNER ${roleId}`);
			log(`setup: created the database ${name}`);
		} else if (existingDatabase.comment === DATABASE_MARK) {
			if (existingDatabase.owner !== role) await maintenance.unsafe(`ALTER DATABASE ${databaseId} OWNER TO ${roleId}`);
			log(`setup: reused the database ${name} from an earlier setup`);
		} else if (existingDatabase.owner === role) {
			// The role's own database, made by hand: setup only adds what is missing (pg_trgm) and leaves it unmarked.
			foreign = true;
			log(`setup: using the existing database ${name}, which ${role} owns`);
		} else {
			const probe = connect(admin, name, timeout);
			let objects: number;
			try {
				objects = await userObjects(probe);
			} finally {
				await probe.end();
			}
			if (objects > 0) {
				throw new DatabaseSetupError(
					`A database named ${name} already exists on this server and holds data this setup did not create. Setup never changes or deletes it: remove it yourself, or install with environment variables instead.`,
				);
			}
			await maintenance.unsafe(`ALTER DATABASE ${databaseId} OWNER TO ${roleId}`);
			log(`setup: took over the empty database ${name}`);
		}
		if (!foreign) await maintenance.unsafe(`COMMENT ON DATABASE ${databaseId} IS ${quoteLiteral(DATABASE_MARK)}`);

		const target = connect(admin, name, timeout);
		try {
			await target.unsafe("CREATE EXTENSION IF NOT EXISTS pg_trgm");
		} finally {
			await target.end();
		}
		log(`setup: pg_trgm is installed in ${name}`);
	} catch (error) {
		throw explain(error, admin, secrets);
	} finally {
		await maintenance.end();
	}

	const settings: PostgresSettings = {
		POSTGRES_HOST: admin.host,
		POSTGRES_PORT: admin.port,
		POSTGRES_DB: name,
		POSTGRES_USER: role,
		POSTGRES_PASSWORD: password,
	};
	try {
		await options.migrate(settings);
	} catch (error) {
		throw explain(error, admin, secrets);
	}
	log(`setup: migrated ${name} as ${role}`);
	return { host: admin.host, port: admin.port, database: name, username: role, password };
}

/** Whether the role signs in with the password; only for a role setup did not create. */
async function signsIn(admin: AdminLogin, role: string, password: string, timeout: number): Promise<boolean> {
	const sql = connect({ ...admin, username: role, password }, "postgres", timeout);
	try {
		await sql`SELECT 1`;
		return true;
	} catch {
		return false;
	} finally {
		await sql.end({ timeout: 1 }).catch(() => undefined);
	}
}

export type ProbeResult = "ready" | "missing" | "unreachable";

// What PostgreSQL answers for a role that does not exist (or a wrong password, which it does not tell apart) and
// for a database that does not exist.
const MISSING = new Set(["28P01", "28000", "3D000"]);

/**
 * Whether the application database the environment names can be used: the role signs in, the database exists and
 * has pg_trgm. "missing" sends setup to its database step; "unreachable" (PostgreSQL still starting, a network
 * problem) leaves it to the startup step, which waits for PostgreSQL as before.
 */
export async function probeApplicationDatabase(settings: PostgresSettings, connectTimeout = 10): Promise<ProbeResult> {
	const sql = postgres({
		host: settings.POSTGRES_HOST,
		port: settings.POSTGRES_PORT,
		database: settings.POSTGRES_DB,
		username: settings.POSTGRES_USER,
		password: settings.POSTGRES_PASSWORD,
		max: 1,
		connect_timeout: connectTimeout,
		onnotice: () => {},
	});
	try {
		const rows = await sql`SELECT 1 AS present FROM pg_extension WHERE extname = 'pg_trgm'`;
		return rows.length > 0 ? "ready" : "missing";
	} catch (error) {
		const errorCode = code(error);
		return errorCode && MISSING.has(errorCode) ? "missing" : "unreachable";
	} finally {
		await sql.end({ timeout: 1 }).catch(() => undefined);
	}
}
