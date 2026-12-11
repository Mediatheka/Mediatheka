import { registry } from "../../../shared/jobs/index.ts";
import { checkAudiobooks } from "./check-audiobooks.ts";
import { checkReindex } from "./check-reindex.ts";
import { checkVideoAvailability } from "./check-video-availability.ts";
import { downloadAudiobook } from "./download-audiobook.ts";
import { downloadPending } from "./download-pending.ts";
import { extractDownload } from "./extract-download.ts";
import { indexPlaylists } from "./index-playlists.ts";
import { manualImport } from "./manual-import.ts";
import { refreshPodcasts } from "./refresh-podcasts.ts";
import { rescanFilesystem } from "./rescan-filesystem.ts";
import { restoreBackup } from "./restore-backup.ts";
import { runBackup } from "./run-backup.ts";
import { subscribeTo } from "./subscribe-to.ts";
import { thumbnailCheck } from "./thumbnail-check.ts";
import { updateSubscribed } from "./update-subscribed.ts";

/** Every job type, one file each; the worker registers them all at startup. */
export const TASK_JOBS = registry([
	updateSubscribed,
	refreshPodcasts,
	downloadPending,
	extractDownload,
	checkReindex,
	checkVideoAvailability,
	manualImport,
	runBackup,
	restoreBackup,
	rescanFilesystem,
	thumbnailCheck,
	indexPlaylists,
	subscribeTo,
	downloadAudiobook,
	checkAudiobooks,
]);
