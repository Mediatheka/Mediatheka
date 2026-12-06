import { z } from "zod";
import { defineJob, notPortedYet } from "../../../shared/jobs/index.ts";

// Data as Django's task takes it (backend/task/tasks.py manual_import). The body is ported by a later issue.
export const manualImportData = z.object({
	ignore_error: z.boolean(),
	prefer_local: z.boolean().nullable().optional(),
});

export const manualImport = defineJob("manual_import", manualImportData, notPortedYet("manual_import"), {
	positional: ["ignore_error", "prefer_local"],
});
