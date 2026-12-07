import { z } from "zod";
import { defineJob, notPortedYet } from "../../../shared/jobs/index.ts";

// Data as Django's task takes it (backend/task/tasks.py run_backup). The worker runs features/backups' handler.
export const runBackupData = z.object({ reason: z.string().optional() });

export const runBackup = defineJob("run_backup", runBackupData, notPortedYet("run_backup"), {
	positional: ["reason"],
});
