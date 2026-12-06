import { z } from "zod";
import { defineJob, notPortedYet } from "../../../shared/jobs/index.ts";

// Data as Django's task takes it (backend/task/tasks.py rescan_filesystem). The body is ported by a later issue.
export const rescanFilesystemData = z.object({
	ignore_error: z.boolean(),
	prefer_local: z.boolean().nullable().optional(),
});

export const rescanFilesystem = defineJob(
	"rescan_filesystem",
	rescanFilesystemData,
	notPortedYet("rescan_filesystem"),
	{
		positional: ["ignore_error", "prefer_local"],
	},
);
