import { randomBytes } from "node:crypto";
import { eq } from "drizzle-orm";
import type { Database } from "../../shared/db/client.ts";
import { authSecret, authSession } from "../../shared/db/schema/index.ts";

/**
 * Better Auth's signing secret: generated on first use and kept in the database, so it survives
 * restarts, needs no new environment variable and is shared by every process of the installation.
 */
export async function loadAuthSecret(database: Database): Promise<string> {
	return database.transaction(async ({ db }) => {
		const [created] = await db
			.insert(authSecret)
			.values({ id: 1, value: randomBytes(32).toString("hex") })
			.onConflictDoNothing()
			.returning({ value: authSecret.value });
		if (created) {
			// Cookies signed before the secret existed never verify again; their sessions go with them.
			await db.delete(authSession);
			return created.value;
		}
		// A concurrent first start inserted the row; its commit is visible to this statement.
		const [row] = await db.select({ value: authSecret.value }).from(authSecret).where(eq(authSecret.id, 1));
		if (!row) throw new Error("auth_secret has no row after inserting one");
		return row.value;
	});
}
