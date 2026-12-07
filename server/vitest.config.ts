import { availableParallelism } from "node:os";
import { defineConfig } from "vitest/config";

export default defineConfig({
	test: {
		include: ["src/**/*.test.ts"],
		// Each test migrates its own in-memory database; a busy machine or CI runner needs the headroom.
		testTimeout: 60_000,
		hookTimeout: 60_000,
		// Vitest's default of one worker per CPU but one leaves a two-CPU runner a single worker, where the files
		// that wait on the clock or on PostgreSQL (scheduler.test.ts waits for a real cron minute) stall the rest.
		maxWorkers: Math.max(availableParallelism() - 1, 2),
	},
});
