import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { hashPassword } from "better-auth/crypto";
import { eq, sql } from "drizzle-orm";
import type { Context } from "hono";
import type { Database } from "../../shared/db/client.ts";
import { appUser } from "../../shared/db/schema/index.ts";
import { EMPTY_SETUP, type StoredDatabase, type StoredSetup, writeStoredSetup } from "../../shared/lib/setup-file.ts";
import {
	type HostProbe,
	inspectStorage,
	type ProcessOwner,
	type StorageReport,
} from "../../shared/storage/writable.ts";
import { insertAccount } from "../auth/accounts.ts";
import type { AuthSettings } from "../auth/index.ts";
import { createAuthService } from "../auth/index.ts";
import { type AdminLogin, DatabaseSetupError } from "./database.ts";

export type SetupStep = "folders" | "database" | "account";

type DatabaseInfo = { host: string; port: number; database: string; username: string };

/**
 * Where the database comes from. "setup": setup creates the role and its password, with whatever host and port the
 * environment pre-fills. "environment": POSTGRES_* name it completely; ready says whether the role signed in to a
 * database with pg_trgm at the start, and if not setup creates exactly that role, with POSTGRES_PASSWORD.
 */
export type DatabasePlan =
	| { from: "setup"; host: string | null; port: number | null; role: string; database: string }
	| { from: "environment"; settings: StoredDatabase; ready: boolean };

/** What the database screen asks: everything, or only the administrator for a database the environment names. */
export type DatabaseStepState = {
	mode: "ask" | "environment";
	host: string | null;
	port: number | null;
	role: string;
	database: string;
};

export type SetupState = {
	complete: boolean;
	folders: StorageReport;
	/** The database the server will use, without its password; null before the database step. */
	database: DatabaseInfo | null;
	/** The database screen; null when the environment's database is ready. */
	databaseStep: DatabaseStepState | null;
	/** Whether setup asks for the first administrator; false when APP_USERNAME and APP_PASSWORD (or OIDC) give it. */
	accountStep: boolean;
	/** APP_USERNAME without its password: the account screen starts with it. */
	accountName: string | null;
};

export type DatabaseRequest = { host?: string; port?: number; username: string; password: string };

const info = (database: StoredDatabase): DatabaseInfo => ({
	host: database.host,
	port: database.port,
	database: database.database,
	username: database.username,
});

export class SetupConflict extends Error {
	readonly step: SetupStep | "complete";

	constructor(message: string, step: SetupStep | "complete") {
		super(message);
		this.name = "SetupConflict";
		this.step = step;
	}
}

export type SetupDeps = {
	mediaDir: string;
	cacheDir: string;
	owner: ProcessOwner;
	host?: HostProbe;
	/** What an earlier, unfinished run of setup stored. */
	initial: StoredSetup | null;
	database: DatabasePlan;
	/** APP_USERNAME with APP_PASSWORD, or OIDC, gives the first administrator: setup has no account step. */
	accountFromEnvironment: boolean;
	/** APP_HOST's origins, accepted besides the stored ones. */
	appHost?: string;
	/** APP_USERNAME without its password, to pre-fill the account screen. */
	accountName?: string | null;
	/** Creates the role (with the given password, or a generated one), its database and pg_trgm, then migrates. */
	provision: (
		admin: AdminLogin,
		target: { role: string; database: string; password?: string },
	) => Promise<StoredDatabase>;
	/** Migrates a database setup did not create, before the account step writes to it. */
	migrate: (database: StoredDatabase) => Promise<void>;
	connect: (database: StoredDatabase) => Database;
	/** The OIDC and proxy settings of the environment; setup signs the new administrator in with them. */
	auth: Omit<AuthSettings, "APP_HOST" | "APP_USERNAME" | "APP_PASSWORD">;
	log?: (line: string) => void;
};

export type AccountResult = {
	cookies: Headers | null;
	mediaHasVideos: boolean;
	csrf: ReturnType<typeof createAuthService>["csrf"];
};

const CHANNEL_ID = /^UC[\w-]{22}$/;
const VIDEO_FILE = /^[\w-]{11}\.mp4$/;

/** Whether the media folder holds a library in the layout the filesystem rescan indexes: <channel_id>/<video_id>.mp4. */
export async function hasLibrary(mediaDir: string): Promise<boolean> {
	let channels: string[];
	try {
		channels = (await readdir(mediaDir, { withFileTypes: true }))
			.filter((entry) => entry.isDirectory() && CHANNEL_ID.test(entry.name))
			.map((entry) => entry.name);
	} catch {
		return false;
	}
	for (const channel of channels) {
		try {
			if ((await readdir(join(mediaDir, channel))).some((name) => VIDEO_FILE.test(name))) return true;
		} catch {
			// An unreadable channel folder says nothing about the others.
		}
	}
	return false;
}

function withOrigin(origins: readonly string[], origin: string): string[] {
	return origins.includes(origin) ? [...origins] : [...origins, origin];
}

/**
 * The web setup's steps. One step runs at a time: every request waits for the one before it, so two browsers
 * cannot create two roles or two first administrators. Once the first administrator exists, every step refuses.
 */
export function createSetupService(deps: SetupDeps) {
	const log = deps.log ?? ((line: string) => console.log(line));
	let stored: StoredSetup = deps.initial ?? EMPTY_SETUP;
	const plan = deps.database;
	let environmentReady = plan.from === "environment" && plan.ready;
	// A database setup prepared is migrated; one the environment had ready is migrated before the account step.
	let migrated = plan.from === "setup" ? stored.database !== null : false;
	let queue: Promise<unknown> = Promise.resolve();
	let finish: () => void = () => {};
	const completed = new Promise<void>((resolve) => {
		finish = resolve;
	});

	function serialized<T>(work: () => Promise<T>): Promise<T> {
		const run = queue.then(work, work);
		queue = run.catch(() => undefined);
		return run;
	}

	async function save(next: StoredSetup): Promise<void> {
		await writeStoredSetup(deps.cacheDir, next);
		stored = next;
	}

	const folders = () => inspectStorage({ mediaDir: deps.mediaDir, cacheDir: deps.cacheDir }, deps.owner, deps.host);

	function requireOpen(): void {
		if (stored.complete) throw new SetupConflict("Setup is already finished.", "complete");
	}

	/** The database the server will use, with its password, once there is one. */
	function target(): StoredDatabase | null {
		if (plan.from === "environment") return environmentReady ? plan.settings : null;
		return stored.database;
	}

	/** Ends setup when the environment gives the account: nothing is left after the database. */
	async function finishWithoutAccount(origins: string[]): Promise<boolean> {
		if (!deps.accountFromEnvironment) return false;
		await save({ ...stored, origins, complete: true });
		log("setup: the first administrator comes from the environment; setup is complete");
		finish();
		return true;
	}

	async function requireFolders(): Promise<void> {
		const report = await folders();
		if (!report.media.writable || !report.cache.writable) {
			throw new SetupConflict("The server cannot write the video and appdata folders yet.", "folders");
		}
	}

	return {
		/** Resolves once the first administrator exists and the setup file says so. */
		completed,

		async state(): Promise<SetupState> {
			const database = target();
			let databaseStep: DatabaseStepState | null = null;
			if (plan.from === "setup") {
				databaseStep = { mode: "ask", host: plan.host, port: plan.port, role: plan.role, database: plan.database };
			} else if (!environmentReady) {
				const { host, port, username, database: name } = plan.settings;
				databaseStep = { mode: "environment", host, port, role: username, database: name };
			}
			return {
				complete: stored.complete,
				folders: await folders(),
				database: database ? info(database) : null,
				databaseStep,
				accountStep: !deps.accountFromEnvironment,
				accountName: deps.accountFromEnvironment ? null : (deps.accountName ?? null),
			};
		},

		configureDatabase(
			request: DatabaseRequest,
			origin: string,
		): Promise<{ database: DatabaseInfo; complete: boolean; mediaHasVideos: boolean }> {
			return serialized(async () => {
				requireOpen();
				await requireFolders();
				const origins = withOrigin(stored.origins, origin);
				const admin = { username: request.username, password: request.password };
				if (plan.from === "environment") {
					if (environmentReady) throw new SetupConflict("The database is ready already.", "account");
					// The environment names the database: host and port come from it, whatever the request says.
					const { host, port, username, database, password } = plan.settings;
					await deps.provision({ ...admin, host, port }, { role: username, database, password });
					environmentReady = true;
					migrated = true;
					// Nothing of the database goes to the file: the environment supplies all of it.
					await save({ ...stored, origins });
				} else {
					if (!request.host) throw new DatabaseSetupError("Enter the PostgreSQL host.", "host");
					if (!request.port) throw new DatabaseSetupError("Enter a port from 1 to 65535.", "port");
					const database = await deps.provision(
						{ ...admin, host: request.host, port: request.port },
						{ role: plan.role, database: plan.database },
					);
					migrated = true;
					await save({ ...stored, database, origins });
				}
				log(`setup: database step done, browser origin ${origin}`);
				const complete = await finishWithoutAccount(origins);
				const ready = target();
				if (!ready) throw new Error("setup: the database step left no database");
				// Without an account step this is the last answer: it offers the rescan like the account step does.
				return { database: info(ready), complete, mediaHasVideos: complete && (await hasLibrary(deps.mediaDir)) };
			});
		},

		createAdministrator(
			c: Context,
			account: { username: string; password: string },
			origin: string,
		): Promise<AccountResult> {
			return serialized(async () => {
				requireOpen();
				if (deps.accountFromEnvironment) {
					throw new SetupConflict("The first administrator comes from the container settings.", "complete");
				}
				const settings = target();
				if (!settings) throw new SetupConflict("Set up the database first.", "database");
				if (!migrated) {
					try {
						await deps.migrate(settings);
					} catch (error) {
						// The database the environment names answered at the start but cannot be prepared now.
						const reason = error instanceof Error ? error.message : String(error);
						throw new SetupConflict(`The database from the container settings cannot be used: ${reason}`, "account");
					}
					migrated = true;
				}
				const origins = withOrigin(stored.origins, origin);
				const database = deps.connect(settings);
				try {
					const passwordHash = await hashPassword(account.password);
					// The lock of ensureInitialAdmin: the environment path and setup never both create a first administrator.
					const created = await database.transaction(async ({ db, rows }) => {
						await rows(sql`SELECT pg_advisory_xact_lock(hashtextextended('youtube-archivar:initial-admin', 0))`);
						const superusers = await db
							.select({ id: appUser.id })
							.from(appUser)
							.where(eq(appUser.isSuperuser, true))
							.limit(1);
						if (superusers.length > 0) return false;
						const taken = await db
							.select({ id: appUser.id })
							.from(appUser)
							.where(eq(appUser.username, account.username))
							.limit(1);
						if (taken.length > 0) throw new SetupConflict("That name belongs to an existing account.", "account");
						await insertAccount(db, { username: account.username, passwordHash, isStaff: true, isSuperuser: true });
						return true;
					});
					const auth = createAuthService(database, {
						...deps.auth,
						APP_HOST: [deps.appHost ?? "", ...origins].join(" ").trim(),
						APP_USERNAME: null,
						APP_PASSWORD: "",
					});
					// A database an earlier run finished has its administrator already: setup ends, the user signs in.
					const cookies = created
						? await auth.signIn(c, { username: account.username, password: account.password, rememberMe: true })
						: null;
					const mediaHasVideos = await hasLibrary(deps.mediaDir);
					await save({ ...stored, origins, complete: true });
					log(
						created
							? `setup: created the first administrator ${account.username}; setup is complete`
							: "setup: an initial administrator exists already; setup is complete",
					);
					finish();
					return { cookies, mediaHasVideos, csrf: auth.csrf };
				} finally {
					await database.close();
				}
			});
		},
	};
}

export type SetupService = ReturnType<typeof createSetupService>;
