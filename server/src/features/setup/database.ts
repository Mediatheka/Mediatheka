import { randomBytes } from "node:crypto";
import postgres from "postgres";
import type { PostgresSettings } from "../../shared/db/client.ts";
import type { StoredDatabase } from "../../shared/lib/setup-file.ts";
import { SCRAM_PASSWORD, scramVerifier } from "./scram.ts";

// The database step of the web setup: with the PostgreSQL administrator's login, typed once and never stored, it
// creates the restricted application role, the database it owns and pg_trgm, then migrates as that role. Each run
// can repeat after a failure: what an earlier run of this setup created is reused, anything else is refused.

export const APP_ROLE = "youtube_archivar";
export const APP_DATABASE = "youtube_archivar";
const REQUIRED_MAJOR = 18;
// PostgreSQL's own databases: never a target, whatever they hold.
const RESERVED_DATABASES = new Set(["postgres", "template0", "template1"]);
// Objects initdb creates have OIDs below this (FirstNormalObjectId); everything made later has one at or above it.
const FIRST_NORMAL_OID = 16384;
// Comments mark what setup created, so a later run reuses it and never takes over a stranger's role or data. The
// mark names this installation (a random identifier in its setup file): two installations on one PostgreSQL server
// never take over each other's role or database, even with the same names.
const MARK_PREFIX = "youtube-archivar setup";
export const roleMark = (installation: string) => `${MARK_PREFIX} ${installation}: application role`;
export const databaseMark = (installation: string) => `${MARK_PREFIX} ${installation}: database`;
const INSTALLATION = /^[a-z0-9-]{8,64}$/;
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
	/** This installation's identifier from its setup file; it marks the role and database setup creates. */
	installation: string;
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
	/** Test seam: runs inside the transaction that creates and marks a new role. */
	roleCreated?: () => Promise<void>;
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

/**
 * Counts every object made after initdb in a database: a row with an OID at or above FIRST_NORMAL_OID in any of its
 * own catalogs (tables, functions, types, schemas, extensions, large objects, publications, event triggers, foreign
 * servers, casts, operators, collations, text search objects, ...). The catalogs are read from PostgreSQL itself, so a
 * kind of object this list does not name still counts, and so do subscriptions, which live in a shared catalog. Only the
 * schemas of temporary objects, which any session may leave behind, are not content. Setup takes over only a database where this is zero.
 */
async function userObjects(sql: Sql): Promise<number> {
	const catalogs = await sql<{ name: string }[]>`
		SELECT c.relname AS name FROM pg_class c
		JOIN pg_attribute a ON a.attrelid = c.oid AND a.attname = 'oid' AND NOT a.attisdropped
		WHERE c.relnamespace = 'pg_catalog'::regnamespace AND c.relkind = 'r' AND NOT c.relisshared
		ORDER BY c.relname
	`;
	if (!catalogs.some(({ name }) => name === "pg_class")) throw new Error("setup: cannot read the database's catalogs");
	const counts = catalogs.map(({ name }) =>
		name === "pg_namespace"
			? `(SELECT count(*) FROM pg_catalog.pg_namespace WHERE oid >= ${FIRST_NORMAL_OID} AND nspname !~ '^pg_(toast_)?temp_')`
			: `(SELECT count(*) FROM pg_catalog.${quoteIdentifier(name)} WHERE oid >= ${FIRST_NORMAL_OID})`,
	);
	counts.push(
		"(SELECT count(*) FROM pg_catalog.pg_subscription s JOIN pg_catalog.pg_database d ON d.oid = s.subdbid WHERE d.datname = current_database())",
	);
	const [row] = await sql.unsafe<{ count: string }[]>(`SELECT ${counts.join(" + ")} AS count`);
	return Number(row?.count ?? 0);
}

type RoleState = { comment: string | null; privileged: boolean };

/**
 * The role's comment, and whether it holds any power beyond signing in: an attribute other than LOGIN and INHERIT, or
 * membership (direct or inherited) in a predefined pg_* role or a role with such an attribute.
 */
async function roleState(sql: Sql, role: string): Promise<RoleState | null> {
	const [row] = await sql<{ comment: string | null; privileged: boolean }[]>`
		SELECT shobj_description(r.oid, 'pg_authid') AS comment,
			r.rolsuper OR r.rolcreaterole OR r.rolcreatedb OR r.rolreplication OR r.rolbypassrls OR EXISTS (
				SELECT 1 FROM pg_roles g
				WHERE g.oid <> r.oid AND pg_has_role(r.oid, g.oid, 'MEMBER')
					AND (g.rolname LIKE 'pg\\_%' OR g.rolsuper OR g.rolcreaterole OR g.rolcreatedb OR g.rolreplication
						OR g.rolbypassrls)
			) AS privileged
		FROM pg_roles r WHERE r.rolname = ${role}
	`;
	return row ?? null;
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
	if (RESERVED_DATABASES.has(name)) {
		throw new DatabaseSetupError(
			`Setup never uses PostgreSQL's own database ${name}: name another database in POSTGRES_DB, or leave it empty.`,
		);
	}
	if (!INSTALLATION.test(options.installation)) throw new Error("setup: invalid installation identifier");
	const log = options.log ?? ((line: string) => console.log(line));
	const timeout = options.connectTimeout ?? 10;
	const where = `${admin.host}:${admin.port}`;
	// URL-safe Base64 of 32 random bytes, or the environment's POSTGRES_PASSWORD. Only a SCRAM verifier ever goes into
	// a statement, so a password PostgreSQL would have to prepare differently is refused before any SQL.
	const password = options.password ?? randomBytes(32).toString("base64url");
	if (!SCRAM_PASSWORD.test(password)) {
		throw new DatabaseSetupError(
			"Setup can create the role only with a POSTGRES_PASSWORD of printable ASCII characters (letters, digits, spaces and punctuation). Choose such a password in the container settings, or create the role yourself.",
		);
	}
	const verifier = scramVerifier(password);
	const secrets = [admin.password, password, verifier];
	const roleId = quoteIdentifier(role);
	const databaseId = quoteIdentifier(name);
	const ourRole = roleMark(options.installation);
	const ourDatabase = databaseMark(options.installation);

	const maintenance = connect(admin, "postgres", timeout);
	try {
		await requirePostgres18(maintenance, where);
		const superuser = await requirePrivileges(maintenance);
		log(`setup: connected to PostgreSQL ${REQUIRED_MAJOR} at ${where} as ${admin.username}`);

		// Everything is checked before anything changes: a refusal leaves role and database as they were.
		const existingRole = await roleState(maintenance, role);
		let roleAction: "create" | "reset" | "adopt";
		if (!existingRole) roleAction = "create";
		else if (existingRole.privileged) {
			throw new DatabaseSetupError(
				`A role named ${role} already exists on this server with more rights than signing in (an attribute such as SUPERUSER, CREATEDB or CREATEROLE, or membership in a privileged role). Setup does not use or change it: choose another role name, or remove the role.`,
			);
		} else if (existingRole.comment === ourRole) roleAction = "reset";
		else if (options.password !== undefined && (await signsIn(admin, role, password, timeout))) roleAction = "adopt";
		else {
			throw new DatabaseSetupError(
				options.password === undefined
					? `A role named ${role} already exists on this server and was not created by this setup. Setup does not change it: remove it, or install with environment variables instead.`
					: `A role named ${role} already exists on this server and does not sign in with POSTGRES_PASSWORD. Setup does not change it: correct POSTGRES_PASSWORD in the container settings, or remove the role.`,
			);
		}

		const [existingDatabase] = await maintenance<{ owner: string; comment: string | null; template: boolean }[]>`
			SELECT pg_get_userbyid(datdba) AS owner, shobj_description(oid, 'pg_database') AS comment,
				datistemplate AS template
			FROM pg_database WHERE datname = ${name}
		`;
		let databaseAction: "create" | "reuse" | "takeover";
		if (!existingDatabase) databaseAction = "create";
		else if (existingDatabase.template) {
			// A template is copied into every database created from it: never setup's, even when empty.
			throw new DatabaseSetupError(
				`The database ${name} is a template on this server. Setup never uses or changes it: name another database in POSTGRES_DB.`,
			);
		} else if (existingDatabase.comment === ourDatabase) databaseAction = "reuse";
		else {
			// Unmarked: someone else's, or a run of this setup that stopped between creating and marking it. Either
			// way setup takes it over only when it is empty.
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
			databaseAction = "takeover";
		}

		const attributes = "LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS INHERIT";
		if (roleAction === "create") {
			// One transaction: a role exists only with its mark, so a stopped run never leaves an unmarked role behind.
			await maintenance.begin(async (tx) => {
				await tx.unsafe(`CREATE ROLE ${roleId} WITH ${attributes} PASSWORD ${quoteLiteral(verifier)}`);
				await tx.unsafe(`COMMENT ON ROLE ${roleId} IS ${quoteLiteral(ourRole)}`);
				await options.roleCreated?.();
			});
			log(`setup: created the role ${role}`);
		} else if (roleAction === "reset") {
			await maintenance.unsafe(`ALTER ROLE ${roleId} WITH ${attributes} PASSWORD ${quoteLiteral(verifier)}`);
			log(`setup: reused the role ${role} from an earlier setup and gave it a new password`);
		} else {
			// The role the environment names, made by hand without any extra rights: setup uses it as it is.
			log(`setup: using the existing role ${role}, which signs in with POSTGRES_PASSWORD`);
		}
		// A non-superuser administrator needs to act as the role to hand it a database (PostgreSQL 16 and later).
		if (!superuser) await maintenance.unsafe(`GRANT ${roleId} TO CURRENT_USER WITH INHERIT FALSE, SET TRUE`);

		if (databaseAction === "create") {
			await maintenance.unsafe(`CREATE DATABASE ${databaseId} OWNER ${roleId}`);
			log(`setup: created the database ${name}`);
		} else {
			if (existingDatabase?.owner !== role) await maintenance.unsafe(`ALTER DATABASE ${databaseId} OWNER TO ${roleId}`);
			log(
				databaseAction === "reuse"
					? `setup: reused the database ${name} from an earlier setup`
					: `setup: took over the empty database ${name}`,
			);
		}
		// CREATE DATABASE cannot run in a transaction; a database left unmarked by a stopped run is empty and taken over.
		await maintenance.unsafe(`COMMENT ON DATABASE ${databaseId} IS ${quoteLiteral(ourDatabase)}`);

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

/**
 * What the start finds for the database the environment names:
 * - "ready": the role signs in to the database and it has pg_trgm.
 * - "missing": the role signs in but the database does not exist (3D000), positive evidence that it was never created.
 * - "refused": PostgreSQL refused the role (a wrong password or a role that does not exist; it does not tell which).
 * - "no-trgm": the database exists without pg_trgm.
 * - "unreachable": anything else, such as PostgreSQL still starting.
 */
export type ProbeResult = "ready" | "missing" | "refused" | "no-trgm" | "unreachable";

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
		return rows.length > 0 ? "ready" : "no-trgm";
	} catch (error) {
		const errorCode = code(error);
		if (errorCode === "3D000") return "missing";
		if (errorCode === "28P01" || errorCode === "28000") return "refused";
		return "unreachable";
	} finally {
		await sql.end({ timeout: 1 }).catch(() => undefined);
	}
}
