import { PGlite } from "@electric-sql/pglite";
import { pg_trgm } from "@electric-sql/pglite/contrib/pg_trgm";
import { drizzle } from "drizzle-orm/pglite";
import { type Database, type Executor, schema } from "./client.ts";
import { migrateAtStartup } from "./startup.ts";

/** The PGlite client stays reachable for pg-boss's own adapter (fromPglite). */
export type PgliteDatabase = Database & { readonly client: PGlite };

/**
 * An in-memory PGlite database for tests (PGlite is a development dependency).
 * Unlike production there is no bootstrap administrator, so pg_trgm is created here, never by a migration;
 * `trgm: false` leaves it out to test that refusal.
 */
export function createPgliteDatabase({ trgm = true }: { trgm?: boolean } = {}): Promise<PgliteDatabase> {
	return open(trgm ? "empty" : "no-trgm");
}

/** Feature tests get isolated copies of the real migrated schema, before any fixture data is inserted. */
export function createMigratedPgliteDatabase(): Promise<PgliteDatabase> {
	return open("migrated");
}

type Template = "empty" | "no-trgm" | "migrated";

async function open(kind: Template): Promise<PgliteDatabase> {
	let dataDir = templates.get(kind);
	if (!dataDir) {
		dataDir = snapshot(kind);
		templates.set(kind, dataDir);
	}
	return wrap(await PGlite.create({ extensions: { pg_trgm }, loadDataDir: await dataDir }));
}

function wrap(client: PGlite): PgliteDatabase {
	const db = drizzle(client, { schema });
	type Target = typeof db | Parameters<Parameters<typeof db.transaction>[0]>[0];
	const executor = (target: Target): Executor => ({
		db: target,
		rows: async (statement) => (await target.execute(statement)).rows,
	});
	return {
		...executor(db),
		kind: "pglite",
		client,
		transaction: (work) => db.transaction((tx) => work(executor(tx))),
		close: () => client.close(),
	};
}

// Vitest isolates each file. Only the immutable data directory is reused, never an open client.
const templates = new Map<Template, Promise<Blob>>();

async function snapshot(kind: Template): Promise<Blob> {
	const template = await PGlite.create({ extensions: { pg_trgm } });
	try {
		if (kind !== "no-trgm") await template.exec("CREATE EXTENSION pg_trgm");
		if (kind === "migrated") await migrateAtStartup(wrap(template));
		return await template.dumpDataDir("none");
	} finally {
		await template.close();
	}
}
