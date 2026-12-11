import { RefreshCw, Download, Trash2 } from 'lucide-react';
import { useConfirm } from './useConfirm';
import { useEffect, useState } from 'react';
import type { BackupListType } from '../../api/loader/loadBackupList';
import humanFileSize from '../../functions/humanFileSize';
import { requestJson, settingsError } from '../lib/settings';
import { backupDate, validateBackups, downloadBackup } from '../lib/settingsBackup';
import { Button } from '../ui/button';

/** onList: every list it loads, so the group's "last backup" follows deletions made here. */
export function SettingsBackups({ onList }: { onList?: (list: BackupListType) => void } = {}) {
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
          onList?.(list);
        }
      })
      .catch(caught => {
        if (!controller.signal.aborted) setError(settingsError(caught));
      });
    return () => controller.abort();
    // onList only reports; a new callback is no reason to load again.
    // eslint-disable-next-line react-hooks/exhaustive-deps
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
          variant="secondary"
          aria-label="Reload backups"
          onClick={() => setRevision(value => value + 1)}
        >
          <RefreshCw aria-hidden="true" />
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
                        variant="secondary"
                        aria-label={`Download ${backup.filename}`}
                        disabled={!!pending}
                        onClick={() => act(backup.filename, () => downloadBackup(backup.filename))}
                      >
                        <Download aria-hidden="true" />
                        Download
                      </Button>
                      <Button
                        variant="destructive"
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
                                variant: 'destructive',
                                icon: Trash2,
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
                        <Trash2 aria-hidden="true" />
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
    <div className="text-sm">
      <div className="space-y-2">
        <p>
          The web UI cannot restore a backup. A restore needs shell access to the server&apos;s
          container; administrator access in the web UI does not grant it.
        </p>
        <ol className="list-decimal space-y-2 pl-5">
          <li>Verify a database backup and rollback plan.</li>
          <li>
            Stop the YouTube Archivar web process and every worker. Ensure no other database clients
            remain connected.
          </li>
          <li>
            With PostgreSQL 18 server and client, run{' '}
            <code className="break-all">
              bun src/index.ts restore &lt;filename&gt; --target-database
              &lt;configured-database&gt; --quiesced
            </code>{' '}
            in /app/server of the application image.
          </li>
          <li>
            Validate restored data before restarting. Dumps include queue state; restored pending
            jobs may run again. Review possible repeated effects first.
          </li>
        </ol>
        <p>
          Full procedure: <code>docs/postgresql-backup.md</code>. Media files require a separate
          backup.
        </p>
      </div>
    </div>
  );
}
