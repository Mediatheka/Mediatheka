import { availableParallelism } from "node:os";
import { defineConfig } from "vitest/config";

export default defineConfig({
	test: {
		include: ["src/**/*.test.ts"],
		// Opening isolated in-memory databases still needs headroom on busy CI runners.
		testTimeout: 60_000,
		hookTimeout: 60_000,
		// Keep the cap even on runners reporting more CPUs than their quota. CI creates four worker databases.
		setupFiles: process.env.SERVER_TEST_PER_WORKER === "1" ? ["./src/shared/db/worker-database.ts"] : [],
		maxWorkers: Math.min(Math.max(availableParallelism() - 1, 2), 4),
	},
});
