import { Hono } from "hono";
import { type BuildIdentity, systemRouter } from "./features/system/index.ts";
import { type Authenticate, noAccounts } from "./shared/middleware/auth.ts";
import { startTimestamp } from "./shared/middleware/start-timestamp.ts";

export type AppDeps = {
	build: BuildIdentity;
	start: string;
	authenticate?: Authenticate;
};

export function createApp({ build, start, authenticate = noAccounts }: AppDeps) {
	return new Hono().use(startTimestamp(start)).route("/", systemRouter({ build, authenticate }));
}

export type App = ReturnType<typeof createApp>;
