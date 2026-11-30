import { useConfirm } from './useConfirm';
import { useEffect, useState } from 'react';
import type { BackupListType } from '../../api/loader/loadBackupList';
import humanFileSize from '../../functions/humanFileSize';
import { requestJson, settingsError } from '../lib/settings';
import { backupDate, validateBackups, downloadBackup } from '../lib/settingsBackup';
import { Button } from '../ui/button';

export function SettingsBackups() {
  const { confirm, dialog } = useConfirm();
  const [backups, setBackups] = useState<BackupListType>();
  const [error, setError] = useState('');
  const [pending, setPending] = useState('');
  const [message, setMessage] = useState('');
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    requestJson<unknown>('/api/appsettings/backup/', { signal: controller.signal })
      .then(value => {
        const list = validateBackups(value);
        if (!controller.signal.aborted) {
          setBackups(list);
          setError('');
        }
      })
      .catch(caught => {
        if (!controller.signal.aborted) setError(settingsError(caught));
      });
    return () => controller.abort();
  }, [revision]);
  async function act(filename: string, action: () => Promise<void>) {
    if (pending) return;
    setPending(filename);
    setError('');
    setMessage('');
    try {
      await action();
    } catch (caught) {
      setError(settingsError(caught));
    } finally {
      setPending('');
    }
  }
  return (
    <div className="space-y-1 px-4 py-2 text-sm">
      {dialog}
      <div className="flex flex-wrap items-center gap-2">
        <span className="flex-1 font-medium">Stored backups</span>
        <span role="status" className="text-muted-foreground">
          {message || (!backups && !error ? 'Loading backups…' : '')}
        </span>
        <Button
          variant="outline"
          size="sm"
          aria-label="Reload backups"
          onClick={() => setRevision(value => value + 1)}
        >
          Reload
        </Button>
      </div>
      {error && (
        <p role="alert" className="text-foreground">
          {error}
        </p>
      )}
      {backups?.length === 0 && <p className="text-muted-foreground">No backups found.</p>}
      {!!backups?.length && (
        <div className="max-h-80 overflow-auto">
          <table className="w-full text-left">
            <caption className="sr-only">Available database backups</caption>
            <thead>
              <tr className="text-muted-foreground">
                <th className="py-1 pr-3 font-medium">Created</th>
                <th className="py-1 pr-3 font-medium">Source</th>
                <th className="py-1 pr-3 text-right font-medium">Size</th>
                <th className="py-1">
                  <span className="sr-only">Actions</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {backups.map(backup => (
                <tr key={backup.filename} className="border-t" title={backup.filename}>
                  <td className="py-1 pr-3 whitespace-nowrap tabular-nums">
                    {backupDate(backup.timestamp)}
                  </td>
                  <td className="py-1 pr-3">{backup.reason}</td>
                  <td className="py-1 pr-3 text-right whitespace-nowrap tabular-nums">
                    {humanFileSize(backup.file_size)}
                  </td>
                  <td className="py-1">
                    <div className="flex flex-wrap justify-end gap-2">
                      <Button
                        variant="outline"
                        size="sm"
                        aria-label={`Download ${backup.filename}`}
                        disabled={!!pending}
                        onClick={() => act(backup.filename, () => downloadBackup(backup.filename))}
                      >
                        Download
                      </Button>
                      <Button
                        variant="destructive"
                        size="sm"
                        aria-label={`Delete ${backup.filename}`}
                        disabled={!!pending}
                        onClick={() =>
                          act(backup.filename, async () => {
                            if (
                              !(await confirm({
                                title: `Delete database backup ${backup.filename}?`,
                                description:
                                  'Permanently delete this backup file. The running database and media files are unchanged.',
                                actionLabel: 'Delete',
                              }))
                            )
                              return;
                            await requestJson(
                              `/api/appsettings/backup/${encodeURIComponent(backup.filename)}/`,
                              { method: 'DELETE' },
                            );
                            setMessage('Database backup deleted.');
                            setRevision(value => value + 1);
                          })
                        }
                      >
                        {pending === backup.filename ? 'Working…' : 'Delete'}
                      </Button>
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

export function RestoreGuide() {
  return (
    <details className="px-4 py-2 text-sm">
      <summary className="cursor-pointer py-1 font-medium">Restore a backup</summary>
      <div className="space-y-2 py-2">
        <p>
          Online restore is disabled. Ask the instance operator to arrange maintenance;
          administrator access in this UI does not grant server access.
        </p>
        <ol className="list-decimal space-y-2 pl-5">
          <li>
            Verify a database backup and rollback plan. Legacy Elasticsearch ZIP/JSON archives
            cannot restore PostgreSQL.
          </li>
          <li>
            Stop all YouTube Archivar web replicas, Procrastinate workers and scheduler. Ensure no
            other database clients remain connected.
          </li>
          <li>
            With PostgreSQL 18 server and client, run{' '}
            <code className="break-all">
              python manage.py restore_backup &lt;filename&gt; --target-database
              &lt;configured-database&gt; --quiesced
            </code>{' '}
            in the application maintenance environment.
          </li>
          <li>
            Validate restored data before restarting. Dumps include queue state; restored pending
            jobs may run again. Review possible repeated effects first.
          </li>
        </ol>
        <p>
          Operator procedure: <code>backend/docs/postgresql-backup.md</code>. Media files require a
          separate backup.
        </p>
      </div>
    </details>
  );
}
