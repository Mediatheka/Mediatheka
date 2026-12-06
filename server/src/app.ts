import { Hono } from "hono";
import { type AuthService, authRouter } from "./features/auth/index.ts";
import { type ChannelsDeps, channelsRouter } from "./features/channels/index.ts";
import { type SettingsService, settingsRouter } from "./features/settings/index.ts";
import { type TaskService, tasksRouter } from "./features/tasks/index.ts";
import { type UsersService, usersRouter } from "./features/users/index.ts";
import { type Authenticate, noAccounts } from "./shared/middleware/auth.ts";
import { startTimestamp } from "./shared/middleware/start-timestamp.ts";

export type AppDeps = {
	build: BuildIdentity;
	start: string;
	/** Accounts and sessions; without it nobody can sign in. */
	auth?: AuthService;
	/** Overrides the resolver of auth, for tests of routes that only need a signed-in account. */
	authenticate?: Authenticate;
	/** Application settings; without it /api/appsettings/config/ is not served. */
	settings?: SettingsService;
	/** Channel routes; left out by tests that do not need a library database. */
	channels?: ChannelsDeps;
	/** The task API and in-app notifications; needs pg-boss for starting tasks. */
	tasks?: TaskService;
	/** Accounts and per-user settings; without it /api/user/account/ and /api/user/me/ are not served. */
	users?: UsersService;
	/** Django's TIME_ZONE (the TZ variable) for timestamps in answers; UTC by default. */
	timeZone?: string;
};


export function createApp({
	build,
	start,
	auth,
	authenticate = auth?.authenticate ?? noAccounts,
	settings,
	channels,
	tasks,
	users,
	timeZone = "UTC",
}: AppDeps) {
	const app = new Hono()
		.use(startTimestamp(start))
		.route("/", systemRouter({ build, authenticate }));
	if (settings) app.route("/", settingsRouter({ service: settings, authenticate }));
	if (channels) app.route("/", channelsRouter({ ...channels, authenticate }));
	if (tasks) app.route("/", tasksRouter({ tasks, authenticate }));
	if (users) app.route("/", usersRouter({ service: users, authenticate, timeZone }));
	return auth ? app.route("/", authRouter(auth)) : app;
}

export type App = ReturnType<typeof createApp>;
