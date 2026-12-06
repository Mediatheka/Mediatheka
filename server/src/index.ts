import { serve } from "@hono/node-server";
import { createApp } from "./app.ts";
import { readBuildIdentity } from "./features/system/index.ts";
import { connectPostgres } from "./shared/db/client.ts";
import { createDjangoConversion } from "./shared/db/django.ts";
import { migrateAtStartup, StartupRefusedError } from "./shared/db/startup.ts";
import { EnvError, loadEnv } from "./shared/lib/env.ts";

// One entry for every process role; "migrate" is the one-shot startup step, the worker joins with worker recovery.
const ROLES = ["web", "migrate"] as const;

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
	} catch (error) {
		if (error instanceof StartupRefusedError) fail(error.message);
		throw error;
	} finally {
		await database.close();
	}
	process.exit(0);
}

const app = createApp({ build: readBuildIdentity(env.APP_APP_DIR), start: env.APP_START });

const server = serve({ fetch: app.fetch, hostname: "0.0.0.0", port: env.APP_PORT }, (info) => {
	console.log(`web listening on port ${info.port}`);
});

for (const signal of ["SIGINT", "SIGTERM"] as const) {
	process.once(signal, () => server.close(() => process.exit(0)));
}
