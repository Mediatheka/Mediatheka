import { z } from "zod";
import { defineJob, notPortedYet } from "../../../shared/jobs/index.ts";
import { libraryAdd } from "../../downloads/youtube-library.ts";

// Data as Django's task takes it (django:task/tasks.py extrac_dl). The body is ported by a later issue.
export const extractDownloadData = z.object({
	youtube_ids: z.union([z.string(), z.array(z.record(z.string(), z.unknown()))]),
	// The add route passes None when ?autostart= is given empty, as Django's view does.
	auto_start: z.boolean().nullish(),
	flat: z.boolean().optional(),
	library: libraryAdd.optional(),
	force: z.boolean().optional(),
	status: z.string().optional(),
});

export const extractDownload = defineJob("extract_download", extractDownloadData, notPortedYet("extract_download"), {
	positional: ["youtube_ids", "auto_start", "flat", "force", "status"],
});
