import { sql } from "drizzle-orm";
import { z } from "zod";
import type { Executor } from "./client.ts";

// Django's "connection" command, which docker_assets/run.sh ran before migrate: PostgreSQL may still be starting
// when the container starts, so the startup step retries for a bounded time and accepts only PostgreSQL 18.

export const POSTGRES_WAIT_MS = 120_000;
const RETRY_MS = 2_000;
const REQUIRED_MAJOR = 18;

export class PostgresWaitError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "PostgresWaitError";
	}
}

export type WaitOptions = {
	timeoutMs?: number;
	now?: () => number;
	sleep?: (ms: number) => Promise<void>;
	log?: (line: string) => void;
};

const versionRow = z.object({ server_version_num: z.coerce.number().int() });

/** Resolves once PostgreSQL 18 answers; a server of another major version stops the wait at once. */
export async function waitForPostgres(database: Pick<Executor, "rows">, options: WaitOptions = {}): Promise<void> {
	const now = options.now ?? Date.now;
	const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
	const log = options.log ?? ((line: string) => console.log(line));
	const deadline = now() + (options.timeoutMs ?? POSTGRES_WAIT_MS);
	log("connect to PostgreSQL");
	let lastError: unknown;
	while (now() < deadline) {
		let major: number;
		try {
			const [row] = await database.rows(sql`SHOW server_version_num`);
			major = Math.floor(versionRow.parse(row).server_version_num / 10_000);
		} catch (error) {
			lastError = error;
			await sleep(Math.min(RETRY_MS, Math.max(0, deadline - now())));
			continue;
		}
		if (major !== REQUIRED_MAJOR) {
			throw new PostgresWaitError(`PostgreSQL ${REQUIRED_MAJOR} required; server reports major ${major}`);
		}
		log(`    ✓ PostgreSQL ${REQUIRED_MAJOR} connection established`);
		return;
	}
	// The error's name only: a driver message can carry the host or role.
	const name = lastError instanceof Error ? lastError.name : "no attempt";
	throw new PostgresWaitError(
		`PostgreSQL connection failed after ${Math.round((options.timeoutMs ?? POSTGRES_WAIT_MS) / 1000)} seconds; check POSTGRES_HOST/PORT and database credentials (${name})`,
	);
}
