import { z } from "zod";
import { defineJob } from "../../../shared/jobs/index.ts";

// The worker swaps in the handler of features/audiobooks; the web process only queues with this schema.
export const downloadAudiobookData = z.object({ book_id: z.number().int().positive() });

export const downloadAudiobook = defineJob("download_audiobook", downloadAudiobookData, async () => {
	throw new Error("download_audiobook runs only in the worker");
});
