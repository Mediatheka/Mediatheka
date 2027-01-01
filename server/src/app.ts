import { Hono } from "hono";
import { type AudiobooksDeps, audiobooksHealth, audiobooksRouter } from "./features/audiobooks/index.ts";
import { type AuthService, authRouter } from "./features/auth/index.ts";
import { type BackupsDeps, backupsRouter } from "./features/backups/index.ts";
import { type ChannelsDeps, channelsRouter } from "./features/channels/index.ts";
import { type DownloadsDeps, downloadsRouter } from "./features/downloads/index.ts";
import {
	type FilesystemRouterDeps,
	filesystemRouter,
	type RefreshRouterDeps,
	refreshRouter,
} from "./features/maintenance/index.ts";
import { type MediaDeps, mediaRouter } from "./features/media/index.ts";
import { type PlaylistsDeps, playlistsRouter } from "./features/playlists/index.ts";
import { type SearchDeps, searchRouter } from "./features/search/index.ts";
import { type CookieDeps, cookieRouter, type SettingsService, settingsRouter } from "./features/settings/index.ts";
import { type OriginStore, originsRouter } from "./features/setup/index.ts";
import { type StatsDeps, statsRouter } from "./features/stats/index.ts";
import { channelMethodFallbacks, type SubscriptionsDeps, subscriptionsRouter } from "./features/subscriptions/index.ts";
import { type BuildIdentity, systemRouter, type UiDeps, uiRouter } from "./features/system/index.ts";
import { type TaskService, tasksRouter } from "./features/tasks/index.ts";
import { type UsersService, usersRouter } from "./features/users/index.ts";
import { type VideosDeps, videosRouter } from "./features/videos/index.ts";
import { appendSlash } from "./shared/middleware/append-slash.ts";
import { type Authenticate, noAccounts } from "./shared/middleware/auth.ts";
import { extensionKeyGate, noExtensionKeys } from "./shared/middleware/extension-key.ts";
import { securityHeaders } from "./shared/middleware/security-headers.ts";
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
	/** /api/appsettings/cookie/; needs the yt-dlp adapter, which validates cookies against YouTube. */
	cookies?: CookieDeps["cookies"];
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
	/** /api/refresh/: the channel and playlist refresh queue; needs the task queue. */
	refresh?: RefreshRouterDeps;
	/** Native database backups under /api/appsettings/backup/; need the cache folder and the task queue. */
	backups?: BackupsDeps;
	/** Filesystem rescan and manual import under /api/appsettings/; need the task queue. */
	filesystem?: FilesystemRouterDeps;
	/** The task API and in-app notifications; needs pg-boss for starting tasks. */
	tasks?: TaskService;
	/** Accounts and per-user settings; without it /api/user/account/ and /api/user/me/ are not served. */
	users?: UsersService;
	/** Django's TIME_ZONE (the TZ variable) for timestamps in answers; UTC by default. */
	timeZone?: string;
	/** Media and cache files; without it /media/ is not served. staticAuthDisabled is DISABLE_STATIC_AUTH. */
	media?: Omit<MediaDeps, "authenticate">;
	/** Video routes and /api/watched/; left out by tests that do not need a library database. */
	videos?: VideosDeps;
	/** /api/search/; left out by tests that do not need a library database. */
	search?: SearchDeps;
	/** /api/appsettings/origins/: the web addresses the host and CSRF checks accept besides APP_HOST. */
	origins?: OriginStore;
	/** /api/audiobooks/ and the audiobooks entry of /api/health/features/. */
	audiobooks?: AudiobooksDeps;
	/** The built web UI and Django's 404 page for every path nothing else answers; mounted last. */
	ui?: UiDeps;
};

export function createApp({
	build,
	start,
	auth,
	authenticate = auth?.authenticate ?? noAccounts,
	settings,
	cookies,
	channels,
	subscriptions,
	stats,
	playlists,
	downloads,
	backups,
	refresh,
	filesystem,
	tasks,
	users,
	timeZone = "UTC",
	media,
	videos,
	search,
	origins,
	audiobooks,
	ui,
}: AppDeps) {
	const base = new Hono();
	// use and route register on base and return it, so base.routes lists every route registered below.
	const app = base
		.use(securityHeaders())
		.use(startTimestamp(start))
		.use(extensionKeyGate(auth?.extensionKeys ?? noExtensionKeys))
		.use(appendSlash(() => base.routes))
		.route(
			"/",
			systemRouter({
				build,
				authenticate,
				features: audiobooks ? async () => ({ audiobooks: await audiobooksHealth(audiobooks) }) : undefined,
			}),
		);
	if (settings) app.route("/", settingsRouter({ service: settings, authenticate }));
	if (cookies) app.route("/", cookieRouter({ cookies, authenticate }));
	if (origins) app.route("/", originsRouter({ store: origins, authenticate }));
	if (channels) app.route("/", channelsRouter({ ...channels, authenticate }));
	if (subscriptions) app.route("/", subscriptionsRouter({ ...subscriptions, authenticate }));
	if (channels && subscriptions) app.route("/", channelMethodFallbacks(authenticate));
	if (stats) app.route("/", statsRouter({ ...stats, authenticate, timeZone }));
	if (playlists) app.route("/", playlistsRouter({ ...playlists, authenticate }));
	if (downloads) app.route("/", downloadsRouter({ ...downloads, authenticate }));
	if (backups) app.route("/", backupsRouter({ ...backups, authenticate }));
	if (refresh) app.route("/", refreshRouter({ ...refresh, authenticate }));
	if (filesystem) app.route("/", filesystemRouter({ ...filesystem, authenticate }));
	if (tasks) app.route("/", tasksRouter({ tasks, authenticate, timeZone }));
	if (users) app.route("/", usersRouter({ service: users, authenticate, timeZone }));
	if (media) app.route("/", mediaRouter({ ...media, authenticate }));
	if (videos) app.route("/", videosRouter({ ...videos, authenticate }));
	if (search) app.route("/", searchRouter({ ...search, authenticate }));
	if (audiobooks) app.route("/", audiobooksRouter({ ...audiobooks, authenticate }));
	if (auth) app.route("/", authRouter(auth));
	if (ui) app.route("/", uiRouter(ui));
	return app;
}

export type App = ReturnType<typeof createApp>;
