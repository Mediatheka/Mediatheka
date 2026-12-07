import { chmod, lstat, mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sql } from "drizzle-orm";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createPgliteDatabase, type PgliteDatabase } from "../../shared/db/pglite.ts";
import { migrateAtStartup } from "../../shared/db/startup.ts";
import { BackupDirError } from "./files.ts";
import { backupStamp, createBackups } from "./service.ts";

// Ported from backend/appsettings/tests/test_postgres_backup_contract.py and the rules of
// appsettings/src/backup.py; pg_dump is a recording stand-in here, the real one runs in restore.test.ts.

const POSTGRES = {
	POSTGRES_HOST: "db.example.com",
	POSTGRES_PORT: 5432,
	POSTGRES_DB: "youtube_archivar",
	POSTGRES_USER: "app",
	POSTGRES_PASSWORD: "secret-password-1",
};

// Prints its version, or records its arguments and environment and writes the dump --file names.
const FAKE_PG_DUMP = `#!/usr/bin/env bash
set -euo pipefail
if [[ "\${1:-}" == "--version" ]]; then echo "pg_dump (PostgreSQL) \${FAKE_MAJOR:-18}.7"; exit 0; fi
printf '%s\\n' "$@" > "$FAKE_LOG.args"
env > "$FAKE_LOG.env"
file=""
while [[ $# -gt 0 ]]; do if [[ "$1" == "--file" ]]; then file="$2"; fi; shift; done
case "\${FAKE_MODE:-ok}" in
	ok) printf 'PGDMP-fake' > "$file" ;;
	empty) ;;
	fail) echo "pg_dump: error: connection refused" >&2; exit 1 ;;
esac
`;

let database: PgliteDatabase;
let root: string;
let cacheDir: string;
let bin: string;
let backupDir: string;

// One migrated database for the file: only the run_backup schedule changes, and each test sets it.
beforeAll(async () => {
	database = await createPgliteDatabase();
	await migrateAtStartup(database);
	return () => database.close();
});

beforeEach(async () => {
	await setRotate(null);
	root = await mkdtemp(join(tmpdir(), "backups-"));
	cacheDir = join(root, "cache");
	backupDir = join(cacheDir, "backup");
	bin = join(root, "bin");
	await mkdir(backupDir, { recursive: true });
	await mkdir(bin);
	await writeFile(join(bin, "pg_dump"), FAKE_PG_DUMP);
	await chmod(join(bin, "pg_dump"), 0o755);
});

afterEach(async () => {
	await rm(root, { recursive: true, force: true });
});

function backups(env: Record<string, string> = {}, now = new Date("2026-12-07T01:02:03.456Z")) {
	return createBackups({
		cacheDir,
		database,
		postgres: POSTGRES,
		subprocessEnv: { PATH: `${bin}:/usr/bin:/bin`, FAKE_LOG: join(root, "call"), ...env },
		now: () => now,
	});
}

async function setRotate(config: string | null) {
	await database.rows(sql`DELETE FROM task_schedule WHERE name = 'run_backup'`);
	if (config !== null) {
		await database.rows(sql`
			INSERT INTO task_schedule (name, schedule, task_config) VALUES ('run_backup', '0 18 0', ${config}::jsonb)
		`);
	}
}

describe("listing", () => {
	it("lists native dumps newest first and nothing else", async () => {
		const files = {
			"backup-20260101T000001Z-auto.dump": "a",
			"backup-20260101T000003Z-manual.dump": "abc",
			"backup-20260101T000002Z-update.dump": "ab",
			"backup-20200101.zip": "legacy",
			"backup-20260101T000004Z-other.dump": "x",
			".20260101T000005Z.abc.dump": "temporary",
		};
		for (const [name, body] of Object.entries(files)) await writeFile(join(backupDir, name), body);
		await symlink(
			join(backupDir, "backup-20260101T000003Z-manual.dump"),
			join(backupDir, "backup-20260101T000009Z-auto.dump"),
		);
		await mkdir(join(backupDir, "backup-20260101T000008Z-auto.dump"));

		expect(await backups().list()).toEqual([
			{
				filename: "backup-20260101T000003Z-manual.dump",
				file_path: join(backupDir, "backup-20260101T000003Z-manual.dump"),
				file_size: 3,
				timestamp: "20260101T000003Z",
				reason: "manual",
			},
			expect.objectContaining({ filename: "backup-20260101T000002Z-update.dump", file_size: 2, reason: "update" }),
			expect.objectContaining({ filename: "backup-20260101T000001Z-auto.dump", file_size: 1, reason: "auto" }),
		]);
	});

	it("creates the backup folder when it is missing", async () => {
		await rm(backupDir, { recursive: true });
		expect(await backups().list()).toEqual([]);
		expect((await lstat(backupDir)).isDirectory()).toBe(true);
	});

	it("names no file outside the folder and no legacy archive", async () => {
		await writeFile(join(cacheDir, "secret.dump"), "secret");
		await writeFile(join(backupDir, "backup-20200101.zip"), "legacy");
		const service = backups();
		for (const name of ["../secret.dump", "backup-20200101.zip", "", "backup-20260101T000001Z-auto.dump/"]) {
			expect(await service.describe(name)).toBeNull();
			expect(await service.remove(name)).toBeNull();
		}
		expect(await readFile(join(cacheDir, "secret.dump"), "utf8")).toBe("secret");
	});

	it("deletes one backup by name", async () => {
		await writeFile(join(backupDir, "backup-20260101T000001Z-auto.dump"), "a");
		const service = backups();
		expect(await service.remove("backup-20260101T000001Z-auto.dump")).toBe(
			join(backupDir, "backup-20260101T000001Z-auto.dump"),
		);
		expect(await service.remove("backup-20260101T000001Z-auto.dump")).toBeNull();
	});
});

describe("rotation", () => {
	async function fill() {
		for (let second = 1; second <= 4; second++) {
			await writeFile(join(backupDir, `backup-20260101T00000${second}Z-auto.dump`), "dump");
		}
		await writeFile(join(backupDir, "backup-20260101T000005Z-manual.dump"), "manual");
		await writeFile(join(backupDir, "backup-20260101T000006Z-update.dump"), "update");
		await writeFile(join(backupDir, "backup-20200101.zip"), "legacy");
		await symlink(
			join(backupDir, "backup-20260101T000005Z-manual.dump"),
			join(backupDir, "backup-20200101T000000Z-auto.dump"),
		);
	}

	it("keeps the configured count of automatic backups and every other file", async () => {
		await fill();
		await setRotate('{"rotate": 2}');
		await backups().rotate();
		expect((await readdir(backupDir)).sort()).toEqual([
			"backup-20200101.zip",
			"backup-20200101T000000Z-auto.dump",
			"backup-20260101T000003Z-auto.dump",
			"backup-20260101T000004Z-auto.dump",
			"backup-20260101T000005Z-manual.dump",
			"backup-20260101T000006Z-update.dump",
		]);
	});

	it.each([null, "{}", '{"rotate": 0}', '{"rotate": -1}', '{"rotate": true}', '{"rotate": 2.0}', '{"rotate": "2"}'])(
		"rotates nothing with schedule config %s",
		async (config) => {
			await fill();
			await setRotate(config);
			expect(await backups().rotate()).toEqual([]);
			expect(await readdir(backupDir)).toHaveLength(8);
		},
	);
});

describe("creating", () => {
	it("dumps as the application role with the password only in its environment", async () => {
		const path = await backups().create("manual");
		expect(path).toBe(join(backupDir, "backup-20261207T010203Z-manual.dump"));
		expect(await readFile(path, "utf8")).toBe("PGDMP-fake");
		expect((await lstat(path)).mode & 0o777).toBe(0o600);
		// The temporary file is gone; only the published backup stays.
		expect(await readdir(backupDir)).toEqual(["backup-20261207T010203Z-manual.dump"]);

		const args = (await readFile(join(root, "call.args"), "utf8")).trim().split("\n");
		expect(args.slice(0, 4)).toEqual(["--format=custom", "--no-owner", "--no-acl", "--exclude-extension=pg_trgm"]);
		expect(args.slice(4, 12)).toEqual([
			"--host",
			"db.example.com",
			"--port",
			"5432",
			"--username",
			"app",
			"--dbname",
			"youtube_archivar",
		]);
		expect(args.join(" ")).not.toContain(POSTGRES.POSTGRES_PASSWORD);
		const env = (await readFile(join(root, "call.env"), "utf8")).split("\n");
		expect(env).toContain(`PGPASSWORD=${POSTGRES.POSTGRES_PASSWORD}`);
		// Nothing but the minimal environment and the password (bash adds PWD, SHLVL and _ itself).
		const names = env.map((line) => line.split("=")[0]).filter((name) => name && !["PWD", "SHLVL", "_"].includes(name));
		expect(names.sort()).toEqual(["FAKE_LOG", "PATH", "PGPASSWORD"]);
	});

	it("rotates after an automatic backup, never after a manual or update one", async () => {
		await setRotate('{"rotate": 1}');
		for (let second = 1; second <= 2; second++) {
			await writeFile(join(backupDir, `backup-20260101T00000${second}Z-auto.dump`), "dump");
		}
		await backups({}, new Date("2026-12-07T00:00:00Z")).create("manual");
		await backups({}, new Date("2026-12-07T00:00:01Z")).create("update");
		expect(await readdir(backupDir)).toHaveLength(4);
		await backups({}, new Date("2026-12-07T00:00:02Z")).create("auto");
		expect((await readdir(backupDir)).sort()).toEqual([
			"backup-20261207T000000Z-manual.dump",
			"backup-20261207T000001Z-update.dump",
			"backup-20261207T000002Z-auto.dump",
		]);
	});

	it.each([
		[{ FAKE_MAJOR: "17" }, /PostgreSQL 18 pg_dump required; found "pg_dump \(PostgreSQL\) 17\.7"/],
		[{ FAKE_MODE: "fail" }, /pg_dump exited with 1: pg_dump: error: connection refused/],
		[{ FAKE_MODE: "empty" }, /pg_dump completed without producing a non-empty backup/],
	])("fails without leaving a file (%o)", async (env, message) => {
		await expect(backups(env).create("manual")).rejects.toThrow(message);
		expect(await readdir(backupDir)).toEqual([]);
	});

	it("refuses another reason and never replaces a backup of the same second", async () => {
		await expect(backups().create("weekly")).rejects.toThrow("backup reason must be auto, manual, or update");
		await backups().create("manual");
		await expect(backups().create("manual")).rejects.toThrow(/EEXIST/);
		expect(await readdir(backupDir)).toEqual(["backup-20261207T010203Z-manual.dump"]);
	});

	it("formats the stamp in UTC", () => {
		expect(backupStamp(new Date("2026-03-29T01:30:00.999+02:00"))).toBe("20260328T233000Z");
	});
});

describe("a backup folder that is a symbolic link", () => {
	it("is refused for listing, reading, download, delete and rotation, and its destination stays untouched", async () => {
		const elsewhere = join(root, "elsewhere");
		await mkdir(elsewhere);
		const names = ["backup-20261207T010000Z-auto.dump", "backup-20261207T010001Z-auto.dump"];
		for (const name of names) await writeFile(join(elsewhere, name), "PGDMP-outside");
		await rm(backupDir, { recursive: true });
		await symlink(elsewhere, backupDir);
		await setRotate('{"rotate": 1}');
		const backups = createBackups({ cacheDir, database, postgres: POSTGRES, subprocessEnv: { PATH: bin } });
		await expect(backups.list()).rejects.toBeInstanceOf(BackupDirError);
		await expect(backups.describe(names[0] as string)).rejects.toBeInstanceOf(BackupDirError);
		await expect(backups.open(names[0] as string)).rejects.toBeInstanceOf(BackupDirError);
		await expect(backups.remove(names[0] as string)).rejects.toBeInstanceOf(BackupDirError);
		await expect(backups.rotate()).rejects.toBeInstanceOf(BackupDirError);
		expect((await readdir(elsewhere)).sort()).toEqual(names);
	});

	it("opens only a regular file of the real folder and reads it from the open handle", async () => {
		const name = "backup-20261207T010002Z-manual.dump";
		await writeFile(join(backupDir, name), "PGDMP-inside");
		await writeFile(join(root, "outside.dump"), "PGDMP-outside");
		await symlink(join(root, "outside.dump"), join(backupDir, "backup-20261207T010003Z-manual.dump"));
		const backups = createBackups({ cacheDir, database, postgres: POSTGRES, subprocessEnv: { PATH: bin } });
		expect(await backups.open("backup-20261207T010003Z-manual.dump")).toBeNull();
		const found = await backups.open(name);
		if (!found) throw new Error("the backup did not open");
		try {
			// Replacing the name after the check changes nothing for the handle already served from.
			await rm(join(backupDir, name));
			await writeFile(join(backupDir, name), "PGDMP-swapped");
			expect(found.file.file_size).toBe("PGDMP-inside".length);
			expect((await found.opened.handle.readFile()).toString()).toBe("PGDMP-inside");
		} finally {
			await found.opened.handle.close();
		}
	});
});
