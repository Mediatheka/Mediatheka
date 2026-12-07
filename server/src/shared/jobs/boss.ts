import { type Clock, type ConstructorOptions, type Db, PgBoss, type Queue } from "pg-boss";
import type { PostgresSettings } from "../db/client.ts";
import { EXCLUSIVE_TASKS, type TaskName } from "./catalog.ts";

/** pg-boss keeps its tables in its own schema, created by the application role that owns the database. */
export const BOSS_SCHEMA = "pgboss";

/**
 * web sends jobs and never works them, so only the worker maintains the queues (supervise) and fires schedules.
 * Both roles start pg-boss; its installation and migrations are serialized by its own advisory lock.
 */
export type BossRole = "web" | "worker";

export type BossConnection = { settings: PostgresSettings } | { db: Db; backend: "pglite" };

/** The process's one pg-boss instance. Its errors are logged; an unhandled "error" event would end the process. */
export function createBoss(
	connection: BossConnection,
	{ role, clock, log = console.error }: { role: BossRole; clock?: Clock; log?: (line: string) => void },
): PgBoss {
	const target: ConstructorOptions =
		"settings" in connection
			? {
					host: connection.settings.POSTGRES_HOST,
					port: connection.settings.POSTGRES_PORT,
					database: connection.settings.POSTGRES_DB,
					user: connection.settings.POSTGRES_USER,
					password: connection.settings.POSTGRES_PASSWORD,
				}
			: { db: connection.db, backend: connection.backend };
	const boss = new PgBoss({
		...target,
		schema: BOSS_SCHEMA,
		schedule: role === "worker",
		supervise: role === "worker",
		instanceName: role,
		...(clock ? { clock } : {}),
	});
	boss.on("error", (error) => log(`pg-boss: ${error instanceof Error ? error.message : String(error)}`));
	return boss;
}

// Procrastinate had no time limit on a run; a download can take hours. Worker loss is handled by the job runner's
// own 120-second heartbeat rule (recovery.ts), not by pg-boss's expiry, so this is pg-boss's maximum.
const EXPIRE_SECONDS = 14 * 24 * 60 * 60;
// A queued job waits until a worker takes it, as Procrastinate's did: pg-boss deletes jobs that are still queued
// once their retention passes (14 days by default) while their task_run stays PENDING. Its largest value, 68 years.
const RETENTION_SECONDS = 2_147_483_647;

/**
 * One queue per task: exclusive tasks run one at a time, further starts wait in the queue. pg-boss never retries a
 * job by itself: the job runner ends every claim and queues further attempts as new jobs (claim.ts).
 */
export function queueOptions(name: TaskName): Omit<Queue, "name"> {
	return {
		policy: EXCLUSIVE_TASKS.has(name) ? "singleton" : "standard",
		retryLimit: 0,
		expireInSeconds: EXPIRE_SECONDS,
		retentionSeconds: RETENTION_SECONDS,
	};
}

/** Creates every task queue that does not exist yet; existing queues keep their stored options. */
export async function ensureQueues(boss: PgBoss, names: Iterable<TaskName>): Promise<void> {
	for (const name of names) await boss.createQueue(name, queueOptions(name));
}
