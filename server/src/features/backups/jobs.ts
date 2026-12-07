import type { PostgresSettings } from "../../shared/db/client.ts";
import { defineJob, type JobDefinition } from "../../shared/jobs/index.ts";
import { restoreBackupData } from "../tasks/jobs/restore-backup.ts";
import { runBackupData } from "../tasks/jobs/run-backup.ts";
import { BACKUP_FILENAME } from "./schema.ts";
import type { Backups } from "./service.ts";

export type BackupJobsDeps = {
	backups: Pick<Backups, "create">;
	postgres: Pick<PostgresSettings, "POSTGRES_DB">;
};

/** The worker's run_backup and restore_backup (backend/task/tasks.py), in place of their not-ported handlers. */
export function backupJobs({ backups, postgres }: BackupJobsDeps): JobDefinition[] {
	return [
		// Returns the new file's path, the task result Django shows.
		defineJob("run_backup", runBackupData, ({ reason = "auto" }) => backups.create(reason), {
			positional: ["reason"],
		}),
		// run_restore_backup: a queued restore (only ever from before the web restore was disabled) fails with the
		// offline procedure, never touching the database.
		defineJob(
			"restore_backup",
			restoreBackupData,
			async ({ filename }, context) => {
				await context.progress(["Restoring backup"]);
				if (!BACKUP_FILENAME.test(filename)) {
					throw new Error("Legacy archives are unsupported; select a native PostgreSQL .dump backup");
				}
				throw new Error(
					"Web restore is disabled. Stop web and workers; verify rollback backup, then run the server entry " +
						`\`restore ${filename} --target-database ${postgres.POSTGRES_DB} --quiesced\`.`,
				);
			},
			{ positional: ["filename"] },
		),
	];
}
