// The native backup files of backend/appsettings/src/backup.py: custom-format pg_dump archives in <cache>/backup.

/** PostgreSQLBackup.FILENAME, matched in full: the only names that are listed, downloaded, deleted or restored. */
export const BACKUP_FILENAME = /^backup-([0-9]{8}T[0-9]{6}Z)-(auto|manual|update)\.dump$/;

export const BACKUP_REASONS = ["auto", "manual", "update"] as const;
export type BackupReason = (typeof BACKUP_REASONS)[number];

export function isBackupReason(value: unknown): value is BackupReason {
	return BACKUP_REASONS.some((reason) => reason === value);
}

/** BackupFileSerializer, in its field order. */
export type BackupFile = {
	filename: string;
	file_path: string;
	file_size: number;
	timestamp: string;
	reason: BackupReason;
};

/** The first bytes of every custom-format archive. */
export const DUMP_SIGNATURE = "PGDMP";

/** The PostgreSQL major version both the client tools and the server must have. */
export const POSTGRES_MAJOR = 18;
