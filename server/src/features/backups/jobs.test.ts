import { describe, expect, it } from "vitest";
import type { JobContext } from "../../shared/jobs/index.ts";
import { backupJobs } from "./jobs.ts";

// backend/task/tasks.py run_backup and run_restore_backup; the worker running run_backup on PostgreSQL 18 is in
// restore.test.ts.

function harness() {
	const created: string[] = [];
	const progress: (readonly string[])[] = [];
	const [runBackup, restoreBackup] = backupJobs({
		backups: {
			create: async (reason) => {
				created.push(reason);
				return `/cache/backup/backup-20261207T010203Z-${reason}.dump`;
			},
		},
		postgres: { POSTGRES_DB: "youtube_archivar" },
	});
	const context: JobContext = {
		taskId: "t1",
		name: "run_backup",
		retryCount: 0,
		progress: async (lines) => {
			progress.push(lines);
		},
		checkpoint: async () => false,
	};
	if (!runBackup || !restoreBackup) throw new Error("both jobs are defined");
	return { runBackup, restoreBackup, created, progress, context };
}

describe("run_backup", () => {
	it("creates an automatic backup by default and returns its path", async () => {
		const { runBackup, created, context } = harness();
		expect(runBackup.name).toBe("run_backup");
		expect(await runBackup.run({}, context)).toBe("/cache/backup/backup-20261207T010203Z-auto.dump");
		expect(await runBackup.run({ reason: "update" }, context)).toBe(
			"/cache/backup/backup-20261207T010203Z-update.dump",
		);
		expect(created).toEqual(["auto", "update"]);
	});
});

describe("restore_backup", () => {
	it("never restores from the worker and names the offline command", async () => {
		const { restoreBackup, created, progress, context } = harness();
		await expect(restoreBackup.run({ filename: "backup-20261207T010203Z-manual.dump" }, context)).rejects.toThrow(
			/^Web restore is disabled\. .*restore backup-20261207T010203Z-manual\.dump --target-database youtube_archivar --quiesced/,
		);
		await expect(restoreBackup.run({ filename: "backup-20200101.zip" }, context)).rejects.toThrow(
			"Legacy archives are unsupported; select a native PostgreSQL .dump backup",
		);
		expect(progress).toEqual([["Restoring backup"], ["Restoring backup"]]);
		expect(created).toEqual([]);
	});
});
