import { z } from "zod";
import { defineJob, notPortedYet } from "../../../shared/jobs/index.ts";

// Data as Django's task takes it (backend/task/tasks.py run_restore_backup). The worker runs features/backups' handler.
export const restoreBackupData = z.object({ filename: z.string() });

export const restoreBackup = defineJob("restore_backup", restoreBackupData, notPortedYet("restore_backup"), {
	positional: ["filename"],
});
