import { z } from "zod";
import { defineJob, notPortedYet } from "../../../shared/jobs/index.ts";

// Data as Django's task takes it (backend/task/tasks.py download_pending). The body is ported by a later issue.
export const downloadPendingData = z.object({
	auto_only: z.boolean().optional(),
	reconcile_retention: z.boolean().optional(),
});

export const downloadPending = defineJob("download_pending", downloadPendingData, notPortedYet("download_pending"), {
	positional: ["auto_only"],
});
