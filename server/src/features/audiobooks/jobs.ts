import { defineJob, type JobDefinition } from "../../shared/jobs/index.ts";
import { checkAudiobooksData } from "../tasks/jobs/check-audiobooks.ts";
import { downloadAudiobookData } from "../tasks/jobs/download-audiobook.ts";
import { type AudiobookJobDeps, createAudiobookDownloader } from "./download.ts";

// The worker swaps these in for the placeholders of features/tasks, which keep the names and schemas.
export function audiobookJobs(deps: AudiobookJobDeps): JobDefinition[] {
	const downloader = createAudiobookDownloader(deps);
	return [
		defineJob("download_audiobook", downloadAudiobookData, (data, context) =>
			downloader.download(data.book_id, context),
		),
		defineJob("check_audiobooks", checkAudiobooksData, (_data, context) => downloader.checkPlaylists(context)),
	];
}
