import type { BackupListType } from '../../api/loader/loadBackupList';
import getApiUrl from '../../configuration/getApiUrl';
import getFetchCredentials from '../../configuration/getFetchCredentials';
import { isoDateTime } from './settingsApplication';

export function backupDate(value: string): string {
  const match = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/.exec(value);
  if (!match) return 'Unknown date';
  const iso = `${match[1]}-${match[2]}-${match[3]}T${match[4]}:${match[5]}:${match[6]}Z`;
  const date = new Date(iso);
  return !Number.isFinite(date.getTime()) || date.toISOString() !== iso.replace('Z', '.000Z')
    ? 'Unknown date'
    : isoDateTime(iso);
}

/** The detail of the Stored backups row. */
export function lastBackupText(list: BackupListType): string {
  const latest = list
    .map(backup => backup.timestamp)
    .sort()
    .at(-1);
  return latest ? `last backup ${backupDate(latest)}` : 'no backup yet';
}

export function validateBackups(value: unknown): BackupListType {
  if (
    !Array.isArray(value) ||
    !value.every(
      item =>
        item &&
        typeof item.filename === 'string' &&
        // The server also lists native dumps created before the prefix changed.
        /^backup-\d{8}T\d{6}Z-(auto|manual|update)\.dump$/.test(item.filename) &&
        typeof item.timestamp === 'string' &&
        backupDate(item.timestamp) !== 'Unknown date' &&
        ['auto', 'manual', 'update'].includes(item.reason) &&
        Number.isSafeInteger(item.file_size) &&
        item.file_size >= 0,
    )
  )
    throw new Error('Invalid database backup list returned by server.');
  return value;
}

export async function downloadBackup(filename: string): Promise<void> {
  const url = `${getApiUrl()}/api/appsettings/backup/${encodeURIComponent(filename)}/download/`;
  const response = await fetch(url, {
    method: 'HEAD',
    credentials: getFetchCredentials(),
  });
  if (!response.ok) throw new Error(`Database backup download failed (${response.status}).`);
  // Let the browser stream the attachment; never buffer a database dump in JavaScript.
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  link.click();
}
