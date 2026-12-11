import { z } from "zod";
import { defineJob } from "../../../shared/jobs/index.ts";

// The worker swaps in the handler of features/audiobooks; schedules and the task API queue it with this schema.
export const checkAudiobooksData = z.object({});

export const checkAudiobooks = defineJob("check_audiobooks", checkAudiobooksData, async () => {
	throw new Error("check_audiobooks runs only in the worker");
});
