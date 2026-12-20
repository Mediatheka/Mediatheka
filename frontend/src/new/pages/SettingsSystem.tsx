import { AccountSettings } from '../components/AccountSettings';
import { ArchiveRestore, DatabaseBackup, List } from 'lucide-react';
import { useEffect, useState } from 'react';
import { AudiobookSettings } from '../components/AudiobookSettings';
import type { BackupListType } from '../../api/loader/loadBackupList';
import { lastBackupText, validateBackups } from '../lib/settingsBackup';
import { saveApplicationSetting } from '../lib/settingsApplication';
import { useApplicationSettings } from '../lib/useApplicationSettings';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from '../ui/dialog';
import useCanManageApp from '../../functions/useCanManageApp';
import useIsAdmin from '../../functions/useIsAdmin';
import { ApiTokenSetting } from '../components/ApiTokenSetting';
import { LibrarySettings } from '../components/LibrarySettings';
import { OriginSettings } from '../components/OriginSettings';
import { InterfaceSettings, PlaybackSettings } from '../components/InterfaceSettings';
import { RestoreGuide, SettingsBackups } from '../components/SettingsBackups';
import { TaskScheduleRow } from '../components/ScheduleRow';
import {
  SettingsColumns,
  SettingsGroup,
  SettingsLoad,
  SettingsRow,
  SwitchSetting,
} from '../components/SettingsRows';
import { requestJson } from '../lib/settings';
import { useRowSave } from '../lib/settingsRow';
import { useSchedules } from '../lib/useSchedules';
import { Button } from '../ui/button';

function CreateBackup({ onQueued }: { onQueued: () => void }) {
  const row = useRowSave('Create Backup');
  return (
    <SettingsRow
      label="Create Backup"
      help="Creates a native PostgreSQL backup in /cache/backup. Media files are not included. Protect downloaded dumps as sensitive data."
      states={[row.state]}
    >
      <Button
        variant="default"
        disabled={row.state.phase === 'saving'}
        onClick={() =>
          void row.run(async () => {
            await requestJson('/api/appsettings/backup/', { method: 'POST' });
            onQueued();
          }, 'Queued, progress is in the header')
        }
      >
        <DatabaseBackup aria-hidden="true" />
        Run
      </Button>
    </SettingsRow>
  );
}

/**
 * The stored backups behind the "last backup" detail: the dialog reports every list it loads (so a deletion shows
 * at once), and after Run the list is read again every few seconds until the queued backup appears.
 */
function useBackupList() {
  const [list, setList] = useState<BackupListType>();
  const [revision, setRevision] = useState(0);
  // The detail when Run was pressed while waiting for the new backup, else null.
  const [waitingFrom, setWaitingFrom] = useState<string | null>(null);
  useEffect(() => {
    const controller = new AbortController();
    requestJson<unknown>('/api/appsettings/backup/', { signal: controller.signal })
      .then(value => {
        if (!controller.signal.aborted) setList(validateBackups(value));
      })
      .catch(() => {});
    return () => controller.abort();
  }, [revision]);
  const detail = list ? lastBackupText(list) : undefined;
  const waiting = waitingFrom !== null && detail === waitingFrom;
  useEffect(() => {
    if (!waiting) return;
    let tries = 0;
    const timer = setInterval(() => {
      tries += 1;
      if (tries > 24) setWaitingFrom(null);
      else setRevision(value => value + 1);
    }, 5000);
    return () => clearInterval(timer);
  }, [waiting]);
  return {
    detail,
    setList,
    watchForNew: () => setWaitingFrom(detail ?? ''),
  };
}

function Backups({ schedules }: { schedules: ReturnType<typeof useSchedules> }) {
  const backups = useBackupList();
  return (
    <SettingsGroup title="Database Backups">
      {schedules.error || !schedules.data ? (
        <SettingsLoad name="schedules" error={schedules.error} retry={schedules.reload} />
      ) : (
        <TaskScheduleRow
          label="Automatic Backup"
          help="Retention applies only to automatic backups after a successful one. Manual and update backups are kept."
          name="run_backup"
          tasks={schedules.data.tasks}
          config={{
            key: 'rotate',
            label: 'Automatic Backups to Keep',
            unit: ['kept', 'kept'],
          }}
          zone={schedules.data.zone}
          reload={schedules.reload}
        />
      )}
      <CreateBackup onQueued={backups.watchForNew} />
      <SettingsRow
        label="Stored Backups"
        help="Download or delete the backups in /cache/backup."
        detail={backups.detail}
      >
        <Dialog>
          <DialogTrigger asChild>
            <Button variant="secondary">
              <List aria-hidden="true" />
              Show Backups
            </Button>
          </DialogTrigger>
          <DialogContent className="sm:max-w-2xl">
            <DialogHeader>
              <DialogTitle>Stored Backups</DialogTitle>
              <DialogDescription>Native PostgreSQL backups in /cache/backup.</DialogDescription>
            </DialogHeader>
            <SettingsBackups onList={backups.setList} />
          </DialogContent>
        </Dialog>
      </SettingsRow>
      <SettingsRow label="Restore" help="Restoring runs offline from the command line.">
        <Dialog>
          <DialogTrigger asChild>
            <Button variant="secondary">
              <ArchiveRestore aria-hidden="true" />
              How to Restore
            </Button>
          </DialogTrigger>
          <DialogContent className="sm:max-w-2xl">
            <DialogHeader>
              <DialogTitle>Restore a Backup</DialogTitle>
              <DialogDescription>Steps for an offline restore.</DialogDescription>
            </DialogHeader>
            <RestoreGuide />
          </DialogContent>
        </Dialog>
      </SettingsRow>
    </SettingsGroup>
  );
}

function Application() {
  return (
    <SettingsGroup title="Application">
      <ApiTokenSetting />
      <OriginSettings />
    </SettingsGroup>
  );
}

function Podcasts() {
  const { settings, error, retry } = useApplicationSettings();
  return (
    <SettingsGroup title="Podcasts">
      {/* Until the stored value is known, the switch would show a guess. */}
      {settings ? (
        <SwitchSetting
          id="podcast-detection"
          label="Podcast Detection"
          help="Use YouTube's podcast label to show podcasts in their own channel tab."
          checked={settings.subscriptions.podcast_detection ?? false}
          onSave={value => saveApplicationSetting('subscriptions', 'podcast_detection', value)}
        />
      ) : (
        <SettingsLoad name="settings" error={error} retry={retry} />
      )}
    </SettingsGroup>
  );
}

function Audiobooks({ schedules }: { schedules: ReturnType<typeof useSchedules> }) {
  return (
    <SettingsGroup title="Audiobooks">
      <AudiobookSettings />
      {schedules.error || !schedules.data ? (
        <SettingsLoad name="schedules" error={schedules.error} retry={schedules.reload} />
      ) : (
        <TaskScheduleRow
          label="Check Audiobook Playlists"
          help="Checks the playlists that audiobooks follow."
          name="check_audiobooks"
          tasks={schedules.data.tasks}
          zone={schedules.data.zone}
          reload={schedules.reload}
        />
      )}
    </SettingsGroup>
  );
}

function ManagedSystem() {
  const admin = Boolean(useIsAdmin());
  const schedules = useSchedules();
  return (
    <SettingsColumns
      left={
        <>
          <Podcasts />
          {admin && <Audiobooks schedules={schedules} />}
          <LibrarySettings schedules={schedules} />
        </>
      }
      right={
        <>
          <InterfaceSettings />
          <PlaybackSettings />
          <AccountSettings />
          {admin && <Application />}
          {admin && <Backups schedules={schedules} />}
        </>
      }
    />
  );
}

export default function SettingsSystem() {
  if (useCanManageApp()) return <ManagedSystem />;
  return (
    <div className="max-w-2xl space-y-5">
      <InterfaceSettings />
      <PlaybackSettings />
      <AccountSettings />
    </div>
  );
}
