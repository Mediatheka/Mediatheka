import { defineConfig } from "drizzle-kit";

// Generation only; the startup step applies migrations with the same journal settings (src/shared/db/migrate.ts).
export default defineConfig({
	dialect: "postgresql",
	schema: "./src/shared/db/schema/index.ts",
	out: "./src/shared/db/migrations",
	migrations: { schema: "public", table: "__drizzle_migrations" },
});
