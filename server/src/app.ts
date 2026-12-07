import { Hono } from "hono";
import { type AuthService, authRouter } from "./features/auth/index.ts";
import { type BackupsDeps, backupsRouter } from "./features/backups/index.ts";
import { type ChannelsDeps, channelsRouter } from "./features/channels/index.ts";
import { type DownloadsDeps, downloadsRouter } from "./features/downloads/index.ts";
import { mediaRouter } from "./features/media/index.ts";
import { type PlaylistsDeps, playlistsRouter } from "./features/playlists/index.ts";
import { type SearchDeps, searchRouter } from "./features/search/index.ts";
import { type SettingsService, settingsRouter } from "./features/settings/index.ts";
import { type StatsDeps, statsRouter } from "./features/stats/index.ts";
import { channelMethodFallbacks, type SubscriptionsDeps, subscriptionsRouter } from "./features/subscriptions/index.ts";
import { type TaskService, tasksRouter } from "./features/tasks/index.ts";
import { type UsersService, usersRouter } from "./features/users/index.ts";
import { type VideosDeps, videosRouter } from "./features/videos/index.ts";
import { type Authenticate, noAccounts } from "./shared/middleware/auth.ts";
import { startTimestamp } from "./shared/middleware/start-timestamp.ts";
import type { Storage } from "./shared/storage/index.ts";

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
	/** Statistics routes; left out by tests that do not need a library database. */
	stats?: StatsDeps;
	/** Subscribing channels with presets, subscribe-all and channel requests; need the task queue. */
	subscriptions?: SubscriptionsDeps;
	/** Playlist routes; need the library database, the media storage and the task queue. */
	playlists?: PlaylistsDeps;
	/** The download queue; needs pg-boss for the tasks it starts. */
	downloads?: DownloadsDeps;
	/** Native database backups under /api/appsettings/backup/; need the cache folder and the task queue. */
	backups?: BackupsDeps;
	/** The task API and in-app notifications; needs pg-boss for starting tasks. */
	tasks?: TaskService;
	/** Accounts and per-user settings; without it /api/user/account/ and /api/user/me/ are not served. */
	users?: UsersService;
	/** Django's TIME_ZONE (the TZ variable) for timestamps in answers; UTC by default. */
	timeZone?: string;
	/** Media and cache files; without it /media/ is not served. staticAuthDisabled is DISABLE_STATIC_AUTH. */
	media?: { storage: Storage; staticAuthDisabled: boolean };
	/** Video routes and /api/watched/; left out by tests that do not need a library database. */
	videos?: VideosDeps;
	/** /api/search/; left out by tests that do not need a library database. */
	search?: SearchDeps;
};


export function createApp({
	build,
	start,
	auth,
	authenticate = auth?.authenticate ?? noAccounts,
	settings,
	channels,
	subscriptions,
	stats,
	playlists,
	downloads,
	backups,
	tasks,
	users,
	timeZone = "UTC",
	media,
	videos,
	search,
}: AppDeps) {
	const app = new Hono()
		.use(startTimestamp(start))
		.route("/", systemRouter({ build, authenticate }));
	if (settings) app.route("/", settingsRouter({ service: settings, authenticate }));
	if (channels) app.route("/", channelsRouter({ ...channels, authenticate }));
	if (subscriptions) app.route("/", subscriptionsRouter({ ...subscriptions, authenticate }));
	if (channels && subscriptions) app.route("/", channelMethodFallbacks(authenticate));
	if (stats) app.route("/", statsRouter({ ...stats, authenticate, timeZone }));
	if (playlists) app.route("/", playlistsRouter({ ...playlists, authenticate }));
	if (downloads) app.route("/", downloadsRouter({ ...downloads, authenticate }));
	if (backups) app.route("/", backupsRouter({ ...backups, authenticate }));
	if (tasks) app.route("/", tasksRouter({ tasks, authenticate, timeZone }));
	if (users) app.route("/", usersRouter({ service: users, authenticate, timeZone }));
	if (media) app.route("/", mediaRouter({ ...media, authenticate }));
	if (videos) app.route("/", videosRouter({ ...videos, authenticate }));
	if (search) app.route("/", searchRouter({ ...search, authenticate }));
	return auth ? app.route("/", authRouter(auth)) : app;
}

export type App = ReturnType<typeof createApp>;
