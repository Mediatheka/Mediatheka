import { defineConfig } from "vitest/config";

export default defineConfig({
	test: {
		include: ["src/**/*.test.ts"],
		// Each test migrates its own in-memory database; a busy machine or CI runner needs the headroom.
		testTimeout: 60_000,
		hookTimeout: 60_000,
	},
});
