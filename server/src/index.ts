import { serve } from "@hono/node-server";
import { createApp } from "./app.ts";
import { AccountError, changePassword, ensureInitialAdmin } from "./features/auth/accounts.ts";
import { createAuthService } from "./features/auth/index.ts";
import { loadAuthSecret } from "./features/auth/secret.ts";
import { applyStartupDefaults, createSettingsService } from "./features/settings/index.ts";
import { readBuildIdentity } from "./features/system/index.ts";
import { createTaskService, TASK_JOBS } from "./features/tasks/index.ts";
import { createUsersService } from "./features/users/index.ts";
import { createSponsorBlockLookup } from "./features/videos/index.ts";
import { connectPostgres } from "./shared/db/client.ts";
import { createDjangoConversion } from "./shared/db/django.ts";
import { migrateAtStartup, StartupRefusedError } from "./shared/db/startup.ts";
import { createBoss, createTaskQueue, ensureQueues, startScheduler, startWorker } from "./shared/jobs/index.ts";
import { EnvError, loadEnv } from "./shared/lib/env.ts";
import { createStorage, StorageError } from "./shared/storage/index.ts";

// One entry for every process role; "migrate" is the one-shot startup step, "worker" works the task queues.
// "change-password <username> <password>" is the offline reset of Django's change_password command.
const ROLES = ["web", "worker", "migrate", "change-password"] as const;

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

if (role === "migrate") {
	// The startup step needs one connection: it runs in one transaction.
	const database = connectPostgres(env, { max: 1 });
	try {
		const convertDjango = createDjangoConversion({ oidcIssuer: env.APP_OIDC_ISSUER, log: (line) => console.log(line) });
		const { state } = await migrateAtStartup(database, { convertDjango });
		console.log(`database migrated (found: ${state})`);
		// startup.py creates the cache folders on every start.
		await createStorage({ mediaDir: env.APP_MEDIA_DIR, cacheDir: env.APP_CACHE_DIR }).ensureCacheFolders();
		for (const line of await applyStartupDefaults(database)) console.log(line);
		// The startup step creates the signing secret, so no web request pays for it.
		await loadAuthSecret(database);
		console.log(`initial administrator: ${await ensureInitialAdmin(database, env)}`);
	} catch (error) {
		if (error instanceof StartupRefusedError || error instanceof AccountError || error instanceof StorageError) {
			fail(error.message);
		}
		throw error;
	} finally {
		await database.close();
	}
	process.exit(0);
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

const database = connectPostgres(env);

if (role === "worker") {
	const boss = createBoss({ settings: env }, { role: "worker" });
	await boss.start();
	const worker = await startWorker({ database, boss, jobs: TASK_JOBS });
	// The worker fires the stored schedules (the Django worker ran its scheduler the same way).
	const scheduler = await startScheduler({
		database,
		boss,
		queue: createTaskQueue({ database, boss, jobs: TASK_JOBS }),
		timeZone: env.TZ,
	});
	console.log(`worker started (${TASK_JOBS.size} task queues, scheduler in ${env.TZ})`);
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
	const enqueue: typeof queue.enqueue = async (...args) => {
		await ready();
		return queue.enqueue(...args);
	};
	const storage = createStorage({ mediaDir: env.APP_MEDIA_DIR, cacheDir: env.APP_CACHE_DIR });
	const app = createApp({
		build,
		start: env.APP_START,
		auth: createAuthService(database, env),
		settings: createSettingsService(database),
		users: createUsersService(database),
		timeZone: env.TZ,
		channels: { database, mediaDir: env.APP_MEDIA_DIR },
		stats: { database },
		playlists: { database, storage, queue: { enqueue } },
		media: {
			storage,
			staticAuthDisabled: env.DISABLE_STATIC_AUTH,
		},
		videos: {
			database,
			mediaDir: env.APP_MEDIA_DIR,
			sponsorBlock: createSponsorBlockLookup({ version: build.version }),
		},
		tasks: createTaskService({
			database,
			queue: {
				enqueue,
				requestStop: queue.requestStop,
			},
		}),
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
