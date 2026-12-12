import { z } from "zod";
import { defineJob, notPortedYet } from "../../../shared/jobs/index.ts";

// Data as Django's task takes it (django:task/tasks.py download_pending). The body is ported by a later issue.
export const downloadPendingData = z.object({
	auto_only: z.boolean().optional(),
	reconcile_retention: z.boolean().optional(),
	// Not Django's: a run retried by hand works on what the failed run left, nothing else.
	retry_of: z.string().min(1).max(64).optional(),
});

export const downloadPending = defineJob("download_pending", downloadPendingData, notPortedYet("download_pending"), {
	positional: ["auto_only"],
});
