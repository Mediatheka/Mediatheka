import { z } from "zod";
import { defineJob, notPortedYet } from "../../../shared/jobs/index.ts";

// Data as Django's task takes it (backend/task/tasks.py check_reindex). The body is ported by a later issue.
export const checkReindexData = z.object({
	data: z.union([z.literal(false), z.record(z.string(), z.unknown())]).optional(),
	extract_videos: z.boolean().optional(),
	scheduled: z.boolean().optional(),
});

export const checkReindex = defineJob("check_reindex", checkReindexData, notPortedYet("check_reindex"), {
	positional: ["data", "extract_videos"],
});
