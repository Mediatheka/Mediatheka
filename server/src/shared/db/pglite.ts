import { PGlite } from "@electric-sql/pglite";
import { pg_trgm } from "@electric-sql/pglite/contrib/pg_trgm";
import { drizzle } from "drizzle-orm/pglite";
import { type Database, type Executor, schema } from "./client.ts";

/** The PGlite client stays reachable for pg-boss's own adapter (fromPglite). */
export type PgliteDatabase = Database & { readonly client: PGlite };

/**
 * An in-memory PGlite database for tests (PGlite is a development dependency).
 * Unlike production there is no bootstrap administrator, so pg_trgm is created here, never by a migration;
 * `trgm: false` leaves it out to test that refusal.
 */
export async function createPgliteDatabase({ trgm = true }: { trgm?: boolean } = {}): Promise<PgliteDatabase> {
	const client = await PGlite.create({ extensions: { pg_trgm }, loadDataDir: await pristine(trgm) });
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

const pristineDataDirs = new Map<boolean, Promise<Blob>>();

// PGlite runs initdb on every create, which costs several times a whole migration. Each process does it once per
// variant and starts every database from a copy of that freshly initialised data directory, so each test still gets
// its own empty cluster.
function pristine(trgm: boolean): Promise<Blob> {
	let dataDir = pristineDataDirs.get(trgm);
	if (!dataDir) {
		dataDir = (async () => {
			const template = await PGlite.create({ extensions: { pg_trgm } });
			if (trgm) await template.exec("CREATE EXTENSION pg_trgm");
			const dump = await template.dumpDataDir("none");
			await template.close();
			return dump;
		})();
		pristineDataDirs.set(trgm, dataDir);
	}
	return dataDir;
}
