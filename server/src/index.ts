import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { serve } from "@hono/node-server";
import { createApp } from "./app.ts";
import {
	type AudiobookJobDeps,
	audiobookJobs,
	audiobookSettingsService,
	audiobooksAvailability,
	audiobookshelfNotifier,
	audioTools,
	cachedAvailability,
	createAudiobookDownloader,
	memo,
} from "./features/audiobooks/index.ts";
import { AccountError, changePassword, ensureInitialAdmin } from "./features/auth/accounts.ts";
import { createAuthService } from "./features/auth/index.ts";
import { loadAuthSecret } from "./features/auth/secret.ts";
import { backupJobs, createBackups, parseRestoreArgs, RestoreError, restoreBackup } from "./features/backups/index.ts";
import { channelTabs } from "./features/channels/index.ts";
import { indexChannel } from "./features/channels/index-channel.ts";
import {
	channelIndexer,
	type DownloadJobsDeps,
	downloadJobs,
	resolveChannelId,
	videoQueue,
} from "./features/downloads/index.ts";
import { recoverTitleFilterFiles } from "./features/downloads/title-filter-files.ts";
import { filesystemJobs, maintenanceJobs } from "./features/maintenance/index.ts";
import { moveLibrary } from "./features/maintenance/move-library.ts";
import { playlistListing } from "./features/playlists/index.ts";
import {
	applyStartupDefaults,
	createSettingsService,
	getSettings,
	readStoredSettings,
} from "./features/settings/index.ts";
import {
	APP_DATABASE,
	APP_ROLE,
	CompletionWriteError,
	confirmCompletion,
	createOriginStore,
	createSetupApp,
	createSetupService,
	probeApplicationDatabase,
	provisionDatabase,
} from "./features/setup/index.ts";
import {
	type RollingWindowDeps,
	reconcileWindow,
	reconcileWindows,
	settingsOf,
	subscriptionJobs,
} from "./features/subscriptions/index.ts";
import { readBuildIdentity, uiRoots } from "./features/system/index.ts";
import { createScheduleService, createTaskService, TASK_JOBS } from "./features/tasks/index.ts";
import { createUsersService } from "./features/users/index.ts";
import { createSponsorBlockLookup } from "./features/videos/index.ts";
import { connectPostgres } from "./shared/db/client.ts";
import { createDjangoConversion } from "./shared/db/django.ts";
import { migrateAtStartup, StartupRefusedError } from "./shared/db/startup.ts";
import { PostgresWaitError, waitForPostgres } from "./shared/db/wait.ts";
import {
	createBoss,
	createTaskQueue,
	ensureQueues,
	registry,
	startScheduler,
	startWorker,
} from "./shared/jobs/index.ts";
import { EnvError, loadEnv, MISSING_APP_HOST } from "./shared/lib/env.ts";
import { postgresCookieStore } from "./shared/runtime/cookie-store.ts";
import { checkStorageWritable, createStorage } from "./shared/storage/index.ts";
import { createYtDlp, type PythonCommand, prepareYtDlp } from "./shared/ytdlp/index.ts";

// One entry for every process role; "setup" serves the web setup until it is complete (and ends at once when the
// environment or an earlier setup configured the server), "migrate" is the one-shot startup step, "worker" works the
// task queues. "change-password <username> <password>" is the offline reset of Django's change_password command, and
// "restore <filename> --target-database <database> --quiesced" the offline restore of its restore_backup command.
const ROLES = ["setup", "web", "worker", "migrate", "change-password", "restore", "move-library"] as const;

function fail(message: string): never {
	console.error(message);
	process.exit(1);
}

const role = process.argv[2];
if (!ROLES.some((known) => known === role)) {
	fail(`unknown role "${role ?? ""}", expected one of: ${ROLES.join(", ")}`);
}

let env: ReturnType<typeof loadEnv>;
try {
	env = loadEnv();
} catch (error) {
	if (error instanceof EnvError) fail(error.message);
	throw error;
}

const owner = { uid: process.getuid?.() ?? -1, gid: process.getgid?.() ?? -1 };

/**
 * An empty cache folder, or one that holds nothing but setup's own config folder: no earlier start of this
 * installation wrote to it. Any other entry, hidden ones too, counts as an earlier start.
 */
async function freshCache(cacheDir: string): Promise<boolean> {
	try {
		return (await readdir(cacheDir, { withFileTypes: true })).every(
			(entry) => entry.name === "config" && entry.isDirectory(),
		);
	} catch (error) {
		return error instanceof Error && "code" in error && error.code === "ENOENT";
	}
}

if (role === "setup") {
	const environmentDatabase = {
		host: env.POSTGRES_HOST,
		port: env.POSTGRES_PORT,
		database: env.POSTGRES_DB,
		username: env.POSTGRES_USER,
		password: env.POSTGRES_PASSWORD,
	};
	// A database the environment names may not exist yet: then setup asks only for the administrator who creates it.
	// Setup opens for that only on positive evidence: the role signs in but its database does not exist, or PostgreSQL
	// refuses the role on a fresh install (a cache folder holding nothing yet). A refused role on an install that ran
	// before (a rotated password), a missing pg_trgm, or a server that does not answer leave it to the startup step,
	// which fails or waits as before; the first visitor never gets the setup of a running installation.
	const where = `${env.POSTGRES_USER}@${env.POSTGRES_HOST}:${env.POSTGRES_PORT}/${env.POSTGRES_DB}`;
	const probe = env.DATABASE_FROM === "environment" ? await probeApplicationDatabase(env) : null;
	const fresh = probe === "refused" && (await freshCache(env.APP_CACHE_DIR));
	const createDatabase = probe === "missing" || fresh;
	if (probe === "no-trgm") {
		console.error(
			`setup: the database ${where} has no pg_trgm extension; as the PostgreSQL administrator run CREATE EXTENSION pg_trgm in it`,
		);
	} else if (probe === "refused" && !fresh) {
		console.warn(`setup: PostgreSQL refused ${where}; the cache folder shows an earlier start, so setup stays closed`);
	}
	// A setup file that says setup finished counts only with an initial administrator in the database: a stop between
	// creating the database and the account reopens the account step instead of starting without an administrator.
	// A database that does not answer leaves setup closed, and the startup step waits or fails as before.
	let initial = env.SETUP;
	let complete = env.SETUP_COMPLETE;
	if (complete && !createDatabase && env.ACCOUNT_FROM === "setup" && initial) {
		const database = connectPostgres(env, { max: 1 });
		try {
			const confirmed = await confirmCompletion(env.APP_CACHE_DIR, initial, database);
			if (!confirmed.complete) {
				console.warn("setup: the database has no initial administrator yet; setup opens at the account");
				initial = confirmed;
				complete = false;
			}
		} catch (error) {
			if (error instanceof CompletionWriteError) {
				await database.close();
				fail(error.message);
			}
			console.warn(
				`setup: cannot confirm the initial administrator (${error instanceof Error ? error.message : String(error)}); setup stays closed`,
			);
		} finally {
			await database.close();
		}
	}
	if (complete && !createDatabase) {
		if (!env.HAS_ORIGIN) fail(MISSING_APP_HOST);
		console.log(env.SETUP?.complete ? "setup: complete" : "setup: configured by the environment");
		process.exit(0);
	}
	if (createDatabase) {
		console.warn(`setup: ${where} does not exist yet; open the web UI to create it`);
	}
	// Folders the server cannot write show on the first setup screen and here; the start goes on.
	await checkStorageWritable({ mediaDir: env.APP_MEDIA_DIR, cacheDir: env.APP_CACHE_DIR }, owner, (line) =>
		console.warn(line),
	);
	const migrate = async (settings: Parameters<typeof connectPostgres>[0]) => {
		const database = connectPostgres(settings, { max: 1 });
		try {
			await waitForPostgres(database, { timeoutMs: 15_000, log: () => {} });
			await migrateAtStartup(database);
		} finally {
			await database.close();
		}
	};
	const settingsOf = (stored: typeof environmentDatabase) => ({
		POSTGRES_HOST: stored.host,
		POSTGRES_PORT: stored.port,
		POSTGRES_DB: stored.database,
		POSTGRES_USER: stored.username,
		POSTGRES_PASSWORD: stored.password,
	});
	const service = createSetupService({
		mediaDir: env.APP_MEDIA_DIR,
		cacheDir: env.APP_CACHE_DIR,
		owner,
		initial,
		database:
			env.DATABASE_FROM === "environment"
				? { from: "environment", settings: environmentDatabase, ready: !createDatabase }
				: {
						from: "setup",
						host: env.SETUP_PREFILL.host,
						port: env.SETUP_PREFILL.port,
						role: env.SETUP_PREFILL.role ?? APP_ROLE,
						database: env.SETUP_PREFILL.database ?? APP_DATABASE,
					},
		accountFromEnvironment: env.ACCOUNT_FROM === "environment",
		appHost: env.APP_HOST,
		accountName: env.SETUP_PREFILL.username,
		provision: (admin, target) => provisionDatabase(admin, { ...target, migrate }),
		migrate: (stored) => migrate(settingsOf(stored)),
		connect: (stored) => connectPostgres(settingsOf(stored), { max: 2 }),
		auth: env,
	});
	const app = createSetupApp({
		start: env.APP_START,
		service,
		ui: uiRoots(env.APP_APP_DIR),
		forwardedAllowIps: env.FORWARDED_ALLOW_IPS,
	});
	const server = serve({ fetch: app.fetch, hostname: "0.0.0.0", port: env.APP_PORT }, (info) => {
		console.log(`setup listening on port ${info.port}: open the web UI to set up Mediatheka`);
	});
	await service.completed;
	// The last answer, with the session cookie, must leave before the port goes to the web server: stop accepting,
	// let the open request finish, close connections as they fall idle, and cut the rest only after a deadline.
	await new Promise<void>((resolve) => {
		const idle = setInterval(() => {
			if ("closeIdleConnections" in server) server.closeIdleConnections();
		}, 50);
		const deadline = setTimeout(() => {
			if ("closeAllConnections" in server) server.closeAllConnections();
		}, 10_000);
		server.close(() => {
			clearInterval(idle);
			clearTimeout(deadline);
			resolve();
		});
	});
	console.log("setup: starting Mediatheka");
	process.exit(0);
}

if (!env.SETUP_COMPLETE) {
	fail("Mediatheka is not set up yet: start the container and open its web UI to run the setup");
}
// Without any web address only localhost could sign in: name APP_HOST, or let setup record the address.
if ((role === "web" || role === "migrate") && !env.HAS_ORIGIN) fail(MISSING_APP_HOST);

if (role === "migrate") {
	// The startup step needs one connection: it runs in one transaction.
	const database = connectPostgres(env, { max: 1 });
	try {
		// Warns with the fix before anything else; the start goes on, so health and the log stay reachable.
		const storage = await checkStorageWritable(
			{ mediaDir: env.APP_MEDIA_DIR, cacheDir: env.APP_CACHE_DIR },
			owner,
			(line) => console.warn(line),
		);
		if (storage.media.reasonCode === "old_media_layout") process.exit(1);
		// The container starts with its database: wait for it like Django's connection command did.
		await waitForPostgres(database);
		const convertDjango = createDjangoConversion({ oidcIssuer: env.APP_OIDC_ISSUER, log: (line) => console.log(line) });
		const { state } = await migrateAtStartup(database, { convertDjango });
		console.log(`database migrated (found: ${state})`);
		// startup.py creates the cache folders on every start; an unwritable cache was named above.
		if (storage.cache.writable) {
			await createStorage({ mediaDir: env.APP_MEDIA_DIR, cacheDir: env.APP_CACHE_DIR }).ensureCacheFolders();
		}
		await recoverTitleFilterFiles(database, env.APP_MEDIA_DIR);
		for (const line of await applyStartupDefaults(database)) console.log(line);
		// The startup step creates the signing secret, so no web request pays for it.
		await loadAuthSecret(database);
		// After the web setup, its first administrator exists; APP_USERNAME is then only the optional OIDC fallback.
		const admin = env.ACCOUNT_FROM === "setup" ? "created by the web setup" : await ensureInitialAdmin(database, env);
		console.log(`initial administrator: ${admin}`);
	} catch (error) {
		if (error instanceof PostgresWaitError || error instanceof StartupRefusedError || error instanceof AccountError) {
			fail(error.message);
		}
		throw error;
	} finally {
		await database.close();
	}
	process.exit(0);
}

if (role === "move-library") {
	const db = connectPostgres(env);
	try {
		const failures = await moveLibrary(db, createStorage({ mediaDir: env.APP_MEDIA_DIR, cacheDir: env.APP_CACHE_DIR }));
		if (failures) process.exitCode = 1;
	} finally {
		await db.close();
	}
	process.exit(process.exitCode ?? 0);
}
if (role === "change-password") {
	const [username, password] = process.argv.slice(3);
	if (username === undefined || password === undefined || process.argv.length !== 5) {
		fail("usage: change-password <username> <password>");
	}
	const database = connectPostgres(env, { max: 1 });
	try {
		console.log(`Changing password for user '${username}'`);
		await changePassword(database, username, password);
		console.log(`    ✓ updated password for user '${username}'`);
	} catch (error) {
		if (error instanceof AccountError) fail(error.message);
		throw error;
	} finally {
		await database.close();
	}
	process.exit(0);
}

if (role === "restore") {
	const request = parseRestoreArgs(process.argv.slice(3));
	if ("usage" in request) fail(request.usage);
	try {
		const generation = await restoreBackup(request, {
			cacheDir: env.APP_CACHE_DIR,
			postgres: env,
			subprocessEnv: env.SUBPROCESS_ENV,
		});
		console.log(`restored ${request.filename} (${generation} database) into ${request.targetDatabase}`);
	} catch (error) {
		if (error instanceof RestoreError) fail(error.message);
		throw error;
	}
	process.exit(0);
}

const database = connectPostgres(env);
// The audiobooks switch and the Audiobookshelf connection, whose API key is encrypted with the auth secret.
const audiobookSettings = audiobookSettingsService(
	database,
	memo(() => loadAuthSecret(database)),
);
const audiobookshelfNotify = audiobookshelfNotifier(() => audiobookSettings.connection());
// The image's Python: it runs yt-dlp and the mutagen tag helper; its PATH comes from the minimal subprocess env.
const PYTHON: PythonCommand = ["python"];
const audiobookRoot = join(env.APP_MEDIA_DIR, "audiobooks");
const storage = createStorage({ mediaDir: env.APP_MEDIA_DIR, cacheDir: env.APP_CACHE_DIR });
const ytdlpFor = (sysPath: readonly string[]) =>
	createYtDlp({
		python: PYTHON,
		cacheDir: env.APP_CACHE_DIR,
		settings: async () => (await getSettings(database)).downloads,
		store: postgresCookieStore(database, (tx) => readStoredSettings(tx, { lock: true })),
		sysPath,
		env: env.SUBPROCESS_ENV,
	});
const backups = createBackups({
	cacheDir: env.APP_CACHE_DIR,
	database,
	postgres: env,
	subprocessEnv: env.SUBPROCESS_ENV,
});

if (role === "worker") {
	// Django's run.sh updated yt-dlp before the worker started; APP_AUTO_UPDATE_YTDLP keeps that contract.
	const prepared = await prepareYtDlp({
		python: PYTHON,
		update: env.APP_AUTO_UPDATE_YTDLP,
		targetDir: "/tmp/yt-dlp",
		env: env.SUBPROCESS_ENV,
	});
	console.log(`yt-dlp ${prepared.version} (${prepared.source})`);
	const ytdlp = ytdlpFor(prepared.sysPath);
	const boss = createBoss({ settings: env }, { role: "worker" });
	await boss.start();
	const queue = createTaskQueue({ database, boss, jobs: TASK_JOBS });
	const windows: RollingWindowDeps = { database, ytdlp, mediaDir: env.APP_MEDIA_DIR };
	const downloadDeps: DownloadJobsDeps = {
		database,
		ytdlp,
		storage,
		appDir: env.APP_APP_DIR,
		cacheDir: env.APP_CACHE_DIR,
		timeZone: env.TZ,
		python: PYTHON,
		tools: { env: env.SUBPROCESS_ENV },
		settings: () => getSettings(database),
		enqueue: (name, data) => queue.enqueue(name, data),
		// PendingList reads a playlist the way update_playlist leaves it.
		playlist: (playlistId) => playlistListing(playlistDeps, playlistId),
		reconcileWindows: async (task) => reconcileWindows(windows, await settingsOf(database), task),
	};
	const videos = videoQueue(downloadDeps);
	const playlistArt = (playlistId: string, source: string | false) => videos.thumbs.playlistArt(playlistId, source);
	const playlistDeps = { database, ytdlp, indexChannel: videos.indexChannel, art: playlistArt };
	const audiobookDeps: AudiobookJobDeps = {
		database,
		root: audiobookRoot,
		ytdlp,
		tools: audioTools({ python: PYTHON, env: env.SUBPROCESS_ENV }),
		enqueue: (name, data, executor) => queue.enqueue(name, data, executor),
		notify: audiobookshelfNotify,
		enabled: (executor) => audiobookSettings.enabled(executor),
	};
	// Moves and deletes a stopped process left half done are settled before any job touches a book folder.
	if ((await audiobookSettings.enabled()) && (await audiobooksAvailability(audiobookRoot)).available) {
		await createAudiobookDownloader(audiobookDeps)
			.recover()
			.catch((error: unknown) => {
				console.warn(
					`audiobooks: recovery failed (${error instanceof Error ? error.name : "error"}); it runs again with the next playlist check`,
				);
			});
	}
	const ported = new Map(
		[
			...downloadJobs(downloadDeps),
			...subscriptionJobs({
				database,
				enqueue: queue.enqueue,
				timeZone: env.TZ,
				ytdlp,
				resolveChannel: (url) => resolveChannelId(database, ytdlp, url),
				indexChannel: videos.indexChannel,
				queueVideos: videos.queueVideos,
				observeChannel: videos.observeChannel,
				channelTabs: async (channelId) => channelTabs(ytdlp, channelId, (await getSettings(database)).subscriptions),
				reconcileWindows: (config, task) => reconcileWindows(windows, config, task),
				// A due check hands its videos-tab listing to the window, which reuses it under the channel's policy lock.
				reconcileWindow: (channelId, entries, fetchedLimit, config, task, variants) =>
					reconcileWindow(windows, channelId, config, task, { entries, fetchedLimit, variants }),
				playlistArt,
			}),
			...backupJobs({ backups, postgres: env }),
			...audiobookJobs(audiobookDeps),
			...maintenanceJobs({
				database,
				storage,
				ytdlp,
				cookieValid: async () => !(await getSettings(database)).downloads.cookie_import || ytdlp.cookies.validate(),
				thumbs: videos.thumbs,
				playlistArt,
				indexChannel: videos.indexChannel,
				indexPlaylists: async (channelId) => {
					await queue.enqueue("index_playlists", { channel_id: channelId });
				},
			}),
			...filesystemJobs({
				database,
				storage,
				python: PYTHON,
				tools: { env: env.SUBPROCESS_ENV },
				ytdlp,
				thumbs: videos.thumbs,
				settings: () => getSettings(database),
				subtitleSettings: async () => (await getSettings(database)).downloads,
				indexChannel: (db, channelId, options) =>
					indexChannel({ ...videos.channelDeps, database: db }, channelId, options),
			}),
		].map((job) => [job.name, job]),
	);
	const jobs = registry([...TASK_JOBS.values()].map((job) => ported.get(job.name) ?? job));
	const worker = await startWorker({ database, boss, jobs });
	// The worker fires the stored schedules (the Django worker ran its scheduler the same way).
	const scheduler = await startScheduler({ database, boss, queue, timeZone: env.TZ });
	console.log(`worker started (${jobs.size} task queues, scheduler in ${env.TZ})`);
	for (const signal of ["SIGINT", "SIGTERM"] as const) {
		process.once(signal, async () => {
			await scheduler.stop();
			await worker.stop();
			await boss.stop({ graceful: true });
			await database.close();
			process.exit(0);
		});
	}
} else {
	// The web process only sends jobs: pg-boss runs without supervision and schedules there. It starts with the first
	// task request, so health and every other route answer while PostgreSQL is still unreachable.
	const boss = createBoss({ settings: env }, { role: "web" });
	let started: Promise<void> | undefined;
	const ready = () => {
		started ??= boss
			.start()
			.then(() => ensureQueues(boss, TASK_JOBS.keys()))
			.catch((error: unknown) => {
				started = undefined;
				throw error;
			});
		return started;
	};
	const queue = createTaskQueue({ database, boss, jobs: TASK_JOBS });
	const build = readBuildIdentity(env.APP_APP_DIR);
	// The web process uses the bundled yt-dlp; only the worker installs APP_AUTO_UPDATE_YTDLP updates.
	const webYtdlp = ytdlpFor([]);
	const enqueue: typeof queue.enqueue = async (...args) => {
		await ready();
		return queue.enqueue(...args);
	};
	// change_subscribe and channel_overwrites index a channel that is not indexed yet in the web process; custom
	// playlists render their artwork there.
	const webIndexer = channelIndexer({
		database,
		ytdlp: webYtdlp,
		storage,
		appDir: env.APP_APP_DIR,
		tools: { env: env.SUBPROCESS_ENV },
		settings: () => getSettings(database),
	});
	const origins = createOriginStore({ appHost: env.APP_HOST, cacheDir: env.APP_CACHE_DIR, setup: env.SETUP });
	const auth = createAuthService(database, env, { origins: origins.stored });
	const app = createApp({
		build,
		start: env.APP_START,
		auth,
		// AppConfig.update_config enqueues refresh_podcasts in the update's transaction when detection turns on.
		settings: createSettingsService(database, {
			podcastDetectionEnabled: async (tx) => {
				await enqueue("refresh_podcasts", {}, tx);
			},
		}),
		cookies: webYtdlp.cookies,
		users: createUsersService(database),
		timeZone: env.TZ,
		channels: {
			database,
			mediaDir: env.APP_MEDIA_DIR,
			resolveChannel: (url) => resolveChannelId(database, webYtdlp, url),
		},
		subscriptions: {
			database,
			enqueue,
			timeZone: env.TZ,
			indexChannel: webIndexer.indexChannel,
			// Keep videos counts and deletes in the web process, through the rolling window's rule and deletion.
			retention: { ytdlp: webYtdlp, mediaDir: env.APP_MEDIA_DIR },
		},
		stats: { database },
		playlists: {
			database,
			storage,
			queue: { enqueue },
			art: (playlistId, source) => webIndexer.thumbs.playlistArt(playlistId, source),
		},
		filesystem: { queue: { enqueue } },
		backups: { backups, queue: { enqueue } },
		media: { database, storage, staticAuthDisabled: env.DISABLE_STATIC_AUTH },
		videos: {
			database,
			mediaDir: env.APP_MEDIA_DIR,
			sponsorBlock: createSponsorBlockLookup({ version: build.version }),
		},
		downloads: { database, enqueue, mediaDir: env.APP_MEDIA_DIR },
		refresh: { database, enqueue },
		search: { database, storage, booksEnabled: () => audiobookSettings.enabled() },
		tasks: createTaskService({
			database,
			timeZone: env.TZ,
			queue: {
				enqueue,
				requestStop: queue.requestStop,
			},
		}),
		origins,
		audiobooks: {
			database,
			root: audiobookRoot,
			enqueue: (name, data, executor) => enqueue(name, data, executor),
			stopTask: queue.requestStop,
			ytdlp: webYtdlp,
			tools: audioTools({ python: PYTHON, env: env.SUBPROCESS_ENV }),
			followSchedule: () => createScheduleService(database).ensure("check_audiobooks"),
			availability: cachedAvailability(() => audiobooksAvailability(audiobookRoot)),
			notify: audiobookshelfNotify,
			settings: audiobookSettings,
		},
		ui: { ...uiRoots(env.APP_APP_DIR), csrf: auth.csrf },
	});

	const server = serve({ fetch: app.fetch, hostname: "0.0.0.0", port: env.APP_PORT }, (info) => {
		console.log(`web listening on port ${info.port}`);
	});

	for (const signal of ["SIGINT", "SIGTERM"] as const) {
		process.once(signal, () =>
			server.close(async () => {
				if (started) await boss.stop({ graceful: false });
				process.exit(0);
			}),
		);
	}
}
