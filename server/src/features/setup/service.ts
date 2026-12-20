import { randomUUID } from "node:crypto";
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { hashPassword } from "better-auth/crypto";
import { eq, sql } from "drizzle-orm";
import type { Context } from "hono";
import type { Database } from "../../shared/db/client.ts";
import { appUser } from "../../shared/db/schema/index.ts";
import {
	EMPTY_SETUP,
	readStoredSetup,
	SetupFileError,
	type StoredDatabase,
	type StoredSetup,
	writeStoredSetup,
} from "../../shared/lib/setup-file.ts";
import { isChannelId, isVideoId } from "../../shared/sources/index.ts";
import { VIDEO_FOLDERS } from "../../shared/storage/storage.ts";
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
		target: { role: string; database: string; password?: string; installation: string },
	) => Promise<StoredDatabase>;
	/** Reads the setup file; every step rereads it, so a folder repaired meanwhile counts. */
	readSetup?: (cacheDir: string) => StoredSetup | null;
	/** Writes the setup file; a test seam for a write that fails. */
	writeSetup?: (cacheDir: string, setup: StoredSetup) => Promise<void>;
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

const isVideoFile = (name: string) => name.endsWith(".mp4") && isVideoId(name.slice(0, -".mp4".length));

/** Whether the media folder holds a library in a layout the filesystem rescan indexes. */
export async function hasLibrary(mediaDir: string): Promise<boolean> {
	for (const folder of VIDEO_FOLDERS) if (await hasVideos(join(mediaDir, folder), folder)) return true;
	return false;
}
async function hasVideos(mediaDir: string, kind: string) {
	let channels: string[];
	try {
		channels = (await readdir(mediaDir, { withFileTypes: true }))
			.filter((entry) => entry.isDirectory() && (kind !== "channels" || isChannelId(entry.name)))
			.map((entry) => entry.name);
	} catch {
		return false;
	}
	for (const channel of channels) {
		try {
			const dir = join(mediaDir, channel);
			for (const entry of await readdir(dir, { withFileTypes: true })) {
				if (
					entry.isFile() &&
					((isChannelId(channel) && isVideoFile(entry.name)) || (kind === "films" && entry.name === `${channel}.mp4`))
				)
					return true;
				if (kind === "series" && entry.isDirectory() && /^Season \d+$/.test(entry.name)) {
					if (
						(await readdir(join(dir, entry.name), { withFileTypes: true })).some(
							(file) => file.isFile() && file.name.endsWith(".mp4"),
						)
					)
						return true;
				}
			}
		} catch {
			// An unreadable channel folder says nothing about the others.
		}
	}
	return false;
}

function withOrigin(origins: readonly string[], origin: string): string[] {
	return origins.includes(origin) ? [...origins] : [...origins, origin];
}

/** Whether the database holds an initial administrator: the committed state that finishes the account step. */
export async function administratorExists(database: Database): Promise<boolean> {
	const rows = await database.db.select({ id: appUser.id }).from(appUser).where(eq(appUser.isSuperuser, true)).limit(1);
	return rows.length > 0;
}

/**
 * At each start: a setup file that says setup finished counts only when the database holds an initial administrator.
 * Without one (a stop between creating a database and the account, say) the file goes back to asking for the
 * account, and the setup to start with is returned.
 */
export async function confirmCompletion(
	cacheDir: string,
	stored: StoredSetup,
	database: Database,
	write: (cacheDir: string, setup: StoredSetup) => Promise<void> = writeStoredSetup,
): Promise<StoredSetup> {
	if (!stored.complete || (await administratorExists(database))) return stored;
	const reopened = { ...stored, complete: false };
	try {
		await write(cacheDir, reopened);
	} catch (error) {
		// Left as it is, the file would let the start go on without an administrator: the start stops instead.
		const reason = error instanceof Error ? error.message : String(error);
		throw new CompletionWriteError(
			`setup: the database has no initial administrator, but the setup file in ${cacheDir} cannot record that setup must ask for one (${reason}); make the cache folder writable and restart`,
		);
	}
	return reopened;
}

/** The setup file cannot be reopened for the account: the start must stop rather than run without an administrator. */
export class CompletionWriteError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "CompletionWriteError";
	}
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
		await (deps.writeSetup ?? writeStoredSetup)(deps.cacheDir, next);
		stored = next;
	}

	/**
	 * Rereads the setup file before a step acts: the cache folder may have been unreadable at the start and repaired
	 * since, or hold what an earlier run stored.
	 */
	function reload(): void {
		let current: StoredSetup | null;
		try {
			current = (deps.readSetup ?? readStoredSetup)(deps.cacheDir);
		} catch (error) {
			if (error instanceof SetupFileError && error.unreadable) {
				throw new SetupConflict("The server cannot read its settings in the appdata folder yet.", "folders");
			}
			throw error;
		}
		stored = current ?? EMPTY_SETUP;
		if (plan.from === "setup" && stored.database !== null) migrated = true;
		// A file repaired while setup runs may say an earlier run finished: then the setup server closes now.
		if (!open()) finish();
	}

	/**
	 * Whether a step is left. The database step and the account are tracked apart: a database the environment names
	 * can be missing although an earlier run finished the account (POSTGRES_DB changed, say), and then setup asks for
	 * that database first, whatever the file says about the account.
	 */
	function databasePending(): boolean {
		return plan.from === "environment" ? !environmentReady : stored.database === null;
	}

	function open(): boolean {
		return databasePending() || !(deps.accountFromEnvironment || stored.complete);
	}

	/** Whether the database holds a first administrator: the committed state that finishes the account step. */
	async function hasAdministrator(settings: StoredDatabase): Promise<boolean> {
		const database = deps.connect(settings);
		try {
			return await administratorExists(database);
		} finally {
			await database.close();
		}
	}

	/** This installation's identifier, stored before the database step changes anything. */
	async function installation(): Promise<string> {
		if (stored.installation) return stored.installation;
		const id = randomUUID();
		await save({ ...stored, installation: id });
		return id;
	}

	const folders = () => inspectStorage({ mediaDir: deps.mediaDir, cacheDir: deps.cacheDir }, deps.owner, deps.host);

	function requireOpen(): void {
		if (!open()) {
			finish();
			throw new SetupConflict("Setup is already finished.", "complete");
		}
	}

	/** The database the server will use, with its password, once there is one. */
	function target(): StoredDatabase | null {
		if (plan.from === "environment") return environmentReady ? plan.settings : null;
		return stored.database;
	}

	async function requireFolders(): Promise<void> {
		const report = await folders();
		if (!report.media.writable || !report.cache.writable) {
			throw new SetupConflict("The server cannot write the media and appdata folders yet.", "folders");
		}
	}

	return {
		/** Resolves once the first administrator exists and the setup file says so. */
		completed,

		async state(): Promise<SetupState> {
			let unreadable = false;
			try {
				reload();
			} catch (error) {
				// A setup file the server may not read shows as an appdata folder to repair, with its chown command.
				if (!(error instanceof SetupConflict)) throw error;
				unreadable = true;
			}
			const report = await folders();
			const shown: StorageReport = unreadable
				? { ...report, cache: { ...report.cache, writable: false, reason: report.cache.reason ?? "EACCES" } }
				: report;
			const database = target();
			let databaseStep: DatabaseStepState | null = null;
			if (plan.from === "setup") {
				databaseStep = { mode: "ask", host: plan.host, port: plan.port, role: plan.role, database: plan.database };
			} else if (!environmentReady) {
				const { host, port, username, database: name } = plan.settings;
				databaseStep = { mode: "environment", host, port, role: username, database: name };
			}
			return {
				complete: !open(),
				folders: shown,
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
				await requireFolders();
				reload();
				requireOpen();
				// A prepared database is final: a repeated step could swap the connection under an existing administrator.
				if (!databasePending()) throw new SetupConflict("The database is ready already.", "account");
				const id = await installation();
				// The account is pending until this database shows its administrator: saved before provisioning makes the
				// database ready, so a stop in between never leaves a finished setup without one.
				if (stored.complete && !deps.accountFromEnvironment) await save({ ...stored, complete: false });
				const origins = withOrigin(stored.origins, origin);
				const admin = { username: request.username, password: request.password };
				let ready: StoredDatabase;
				let next: StoredSetup;
				if (plan.from === "environment") {
					// The environment names the database: host and port come from it, whatever the request says.
					const { host, port, username, database, password } = plan.settings;
					await deps.provision({ ...admin, host, port }, { role: username, database, password, installation: id });
					ready = plan.settings;
					// Nothing of the database goes to the file: the environment supplies all of it.
					next = { ...stored, origins };
				} else {
					if (!request.host) throw new DatabaseSetupError("Enter the PostgreSQL host.", "host");
					if (!request.port) throw new DatabaseSetupError("Enter a port from 1 to 65535.", "port");
					ready = await deps.provision(
						{ ...admin, host: request.host, port: request.port },
						{ role: plan.role, database: plan.database, installation: id },
					);
					next = { ...stored, database: ready, origins };
				}
				// The account is done when the environment gives it, or when this database holds an administrator already
				// (an earlier run's); otherwise the account step follows.
				const complete = deps.accountFromEnvironment || (await hasAdministrator(ready));
				// Saved before the step counts as done: a write that fails leaves the step open, and a retry provisions
				// again (reusing what this run created) and saves.
				await save({ ...next, complete });
				if (plan.from === "environment") environmentReady = true;
				migrated = true;
				log(`setup: database step done, browser origin ${origin}`);
				if (complete) log("setup: the first administrator exists already; setup is complete");
				// Without an account step this is the last answer: it offers the rescan like the account step does.
				const mediaHasVideos = complete && (await hasLibrary(deps.mediaDir));
				// Only now, with the answer complete, may the setup server begin to close.
				if (complete) finish();
				return { database: info(ready), complete, mediaHasVideos };
			});
		},

		createAdministrator(
			c: Context,
			account: { username: string; password: string },
			origin: string,
		): Promise<AccountResult> {
			return serialized(async () => {
				await requireFolders();
				reload();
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
				const database = deps.connect(settings);
				let saved = false;
				try {
					const passwordHash = await hashPassword(account.password);
					// The lock of ensureInitialAdmin: the environment path and setup never both create a first administrator.
					const existing = await database.transaction(async ({ db, rows }) => {
						await rows(sql`SELECT pg_advisory_xact_lock(hashtextextended('youtube-archivar:initial-admin', 0))`);
						const superusers = await db
							.select({ username: appUser.username })
							.from(appUser)
							.where(eq(appUser.isSuperuser, true))
							.limit(1);
						if (superusers[0]) return superusers[0].username;
						const taken = await db
							.select({ id: appUser.id })
							.from(appUser)
							.where(eq(appUser.username, account.username))
							.limit(1);
						if (taken.length > 0) throw new SetupConflict("That name belongs to an existing account.", "account");
						await insertAccount(db, { username: account.username, passwordHash, isStaff: true, isSuperuser: true });
						return null;
					});
					const candidates = withOrigin(stored.origins, origin);
					const auth = createAuthService(database, {
						...deps.auth,
						APP_HOST: [deps.appHost ?? "", ...candidates].join(" ").trim(),
						APP_USERNAME: null,
						APP_PASSWORD: "",
					});
					// After an attempt that stopped before its write, the same name and password sign in as before; any other
					// account ends setup without signing in.
					const cookies =
						existing === null || existing === account.username
							? await auth.signIn(c, { username: account.username, password: account.password, rememberMe: true })
							: null;
					// The browser's address joins the accepted ones only for the request that created the administrator or
					// signed in as it; a stranger finishing a stopped setup leaves them as they were.
					const origins = existing === null || cookies !== null ? candidates : stored.origins;
					// The committed administrator is what finishes setup; the file follows it. A stop or a failed write
					// between the commit and this write leaves setup open, and the next attempt finds the administrator and
					// finishes without creating another.
					await save({ ...stored, origins, complete: true });
					saved = true;
					log(
						existing === null
							? `setup: created the first administrator ${account.username}; setup is complete`
							: "setup: an initial administrator exists already; setup is complete",
					);
					const mediaHasVideos = await hasLibrary(deps.mediaDir);
					return { cookies, mediaHasVideos, csrf: auth.csrf };
				} finally {
					await database.close();
					// Signalled once setup is complete, even when signing in failed; the setup server drains the answer
					// before it closes.
					if (saved) finish();
				}
			});
		},
	};
}

export type SetupService = ReturnType<typeof createSetupService>;
