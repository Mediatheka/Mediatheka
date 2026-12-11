// The allowlisted tasks with their titles and groups (django:task/src/task_config.py). The names and groups stay
// as Django has them; the titles are display text in the task API and the progress messages, in sentence case.
// "Downloading" is the title the recorded contract asserts.

export type TaskConfig = Readonly<{ title: string; group: string; api_start: boolean; api_stop: boolean }>;

export const TASK_CONFIG = {
	update_subscribed: { title: "Check subscriptions", group: "download:scan", api_start: true, api_stop: true },
	refresh_podcasts: {
		title: "Refresh podcast labels",
		group: "subscription:podcasts",
		api_start: false,
		api_stop: true,
	},
	download_pending: { title: "Downloading", group: "download:run", api_start: true, api_stop: true },
	extract_download: { title: "Add to download queue", group: "download:add", api_start: false, api_stop: true },
	check_reindex: { title: "Refresh channels and playlists", group: "reindex:run", api_start: false, api_stop: false },
	check_video_availability: {
		title: "Check video availability",
		group: "availability:check",
		api_start: false,
		api_stop: false,
	},
	manual_import: { title: "Manual video import", group: "setting:import", api_start: false, api_stop: false },
	run_backup: { title: "Database backup", group: "setting:backup", api_start: true, api_stop: false },
	restore_backup: { title: "Restore backup", group: "setting:restore", api_start: false, api_stop: false },
	rescan_filesystem: {
		title: "Rescan filesystem",
		group: "setting:filesystemscan",
		api_start: false,
		api_stop: false,
	},
	thumbnail_check: {
		title: "Check thumbnails",
		group: "setting:thumbnailcheck",
		api_start: true,
		api_stop: false,
	},
	index_playlists: {
		title: "Index channel playlists",
		group: "channel:indexplaylist",
		api_start: false,
		api_stop: false,
	},
	subscribe_to: { title: "Add subscription", group: "subscription:add", api_start: false, api_stop: false },
	// Audiobooks, not Django tasks.
	download_audiobook: { title: "Download audiobook", group: "audiobook:download", api_start: false, api_stop: true },
	check_audiobooks: {
		title: "Check audiobook playlists",
		group: "audiobook:check",
		api_start: true,
		api_stop: true,
	},
} as const satisfies Record<string, TaskConfig>;

export type TaskName = keyof typeof TASK_CONFIG;

export const TASK_NAMES = Object.keys(TASK_CONFIG) as TaskName[];

export function isTaskName(name: string): name is TaskName {
	return Object.hasOwn(TASK_CONFIG, name);
}

/**
 * Tasks of which only one runs at a time; a further start is accepted and waits until the running one ends
 * (Procrastinate's lock "task:<name>", django:task/jobs.py SINGLETON_TASKS). Only extract_download runs in parallel.
 */
export const EXCLUSIVE_TASKS: ReadonlySet<TaskName> = new Set<TaskName>([
	"update_subscribed",
	"refresh_podcasts",
	"download_pending",
	"check_reindex",
	"check_video_availability",
	"manual_import",
	"run_backup",
	"restore_backup",
	"rescan_filesystem",
	"thumbnail_check",
	"subscribe_to",
	"index_playlists",
	// One book at a time, so a long playlist does not run beside another and double the load on YouTube.
	"download_audiobook",
	"check_audiobooks",
]);

/** The one task whose run resumes after worker loss; every other interrupted task fails. */
export const DOWNLOAD_TASK: TaskName = "download_pending";

/**
 * Attempts a run may add by asking for a retry (RetryJob): Procrastinate retried only on JobRetry, which only
 * downloads raise, with three attempts in all. Every other failure is final and needs an explicit new start.
 */
export function retryLimit(name: TaskName): number {
	return name === DOWNLOAD_TASK ? 2 : 0;
}
