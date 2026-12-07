import { sql } from "drizzle-orm";
import { beforeAll, describe, expect, it } from "vitest";
import { connectPostgres, type Database } from "../../shared/db/client.ts";
import { oidcProviderId } from "../../shared/db/django.ts";
import { createPgliteDatabase } from "../../shared/db/pglite.ts";
import { migrateAtStartup } from "../../shared/db/startup.ts";
import { holdTestDatabase, postgresSettingsFromUrl, resetDatabase } from "../../shared/db/testing.ts";
import { resolveOidcAccount } from "./accounts.ts";

// backend/user/tests/test_oidc_race.py: concurrent first logins cannot orphan or duplicate federated accounts.
// On PGlite in every run and on PostgreSQL 18 as the restricted role when SERVER_TEST_POSTGRES_URL is set (CI).

const postgresUrl = process.env.SERVER_TEST_POSTGRES_URL;
if (process.env.CI && !postgresUrl) throw new Error("SERVER_TEST_POSTGRES_URL must be set in CI");
// The returned release runs once the file's tests are done; waiting for the other files may take minutes.
beforeAll(
	async () => (postgresUrl ? await holdTestDatabase(postgresSettingsFromUrl(postgresUrl)) : undefined),
	600_000,
);

const backends: { name: string; open(): Promise<Database> }[] = [
	{
		name: "PGlite",
		async open() {
			const database = await createPgliteDatabase();
			await migrateAtStartup(database);
			return database;
		},
	},
];
if (postgresUrl) {
	backends.push({
		name: "PostgreSQL",
		async open() {
			const database = connectPostgres(postgresSettingsFromUrl(postgresUrl));
			await resetDatabase(database);
			await migrateAtStartup(database);
			return database;
		},
	});
}

function barrier(parties: number): () => Promise<void> {
	let waiting = 0;
	let open: () => void = () => {};
	const opened = new Promise<void>((resolve) => {
		open = resolve;
	});
	return async () => {
		waiting += 1;
		if (waiting === parties) open();
		await opened;
	};
}

for (const backend of backends) {
	describe(`concurrent first OIDC login on ${backend.name}`, () => {
		it("signs both in as one account with one identity", async () => {
			const database = await backend.open();
			try {
				const providerId = oidcProviderId("https://identity.example/");
				// Both pass the lookup before either creates, as Django's test forces with a barrier.
				const beforeCreate = barrier(2);
				const ids = await Promise.all(
					[0, 1].map(() => resolveOidcAccount(database, providerId, "same-subject", { beforeCreate })),
				);
				expect(ids[0]).toBe(ids[1]);
				const counts = await database.rows(sql`
					SELECT (SELECT count(*) FROM app_user)::int AS users, (SELECT count(*) FROM auth_account)::int AS identities`);
				expect(counts).toEqual([{ users: 1, identities: 1 }]);
			} finally {
				await database.close();
			}
		});
	});
}
