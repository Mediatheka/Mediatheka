import useCanManageApp from '../../functions/useCanManageApp';
import useIsAdmin from '../../functions/useIsAdmin';
import { ApiTokenSetting } from '../components/ApiTokenSetting';
import { LibrarySettings } from '../components/LibrarySettings';
import { InterfaceSettings } from '../components/InterfaceSettings';
import { RestoreGuide, SettingsBackups } from '../components/SettingsBackups';
import { SettingsNotifications } from '../components/SettingsNotifications';
import { TaskScheduleRow } from '../components/ScheduleRow';
import {
  SettingsColumns,
  SettingsGroup,
  SettingsLoad,
  SettingsRow,
  SwitchSetting,
} from '../components/SettingsRows';
import { requestJson } from '../lib/settings';
import { saveApplicationSetting } from '../lib/settingsApplication';
import { useRowSave } from '../lib/settingsRow';
import { useApplicationSettings } from '../lib/useApplicationSettings';
import { useSchedules } from '../lib/useSchedules';
import { Button } from '../ui/button';

function CreateBackup() {
  const row = useRowSave('Create backup');
  return (
    <SettingsRow
      label="Create backup"
      help="Creates a native PostgreSQL backup in cache/backup. Media files are not included. Protect downloaded dumps as sensitive data."
      states={[row.state]}
    >
      <Button
        variant="default"
        size="sm"
        disabled={row.state.phase === 'saving'}
        onClick={() =>
          void row.run(
            () => requestJson('/api/appsettings/backup/', { method: 'POST' }),
            'Queued, progress is in the header',
          )
        }
      >
        Run
      </Button>
    </SettingsRow>
  );
}

function Backups({ schedules }: { schedules: ReturnType<typeof useSchedules> }) {
  return (
    <SettingsGroup title="Database backups">
      {schedules.error || !schedules.data ? (
        <SettingsLoad name="schedules" error={schedules.error} retry={schedules.reload} />
      ) : (
        <TaskScheduleRow
          label="Automatic backup"
          help="Retention applies only to automatic backups after a successful one. Manual and update backups are kept."
          name="run_backup"
          tasks={schedules.data.tasks}
          config={{
            key: 'rotate',
            label: 'Automatic backups to keep',
            summary: count => `keep ${count}`,
          }}
          zone={schedules.data.zone}
          reload={schedules.reload}
        />
      )}
      <CreateBackup />
      <SettingsBackups />
      <RestoreGuide />
    </SettingsGroup>
  );
}

function Application({ admin }: { admin: boolean }) {
  const { settings, error, retry } = useApplicationSettings();
  return (
    <SettingsGroup title="Application">
      {!settings ? (
        <SettingsLoad name="settings" error={error} retry={retry} />
      ) : (
        <SwitchSetting
          id="enable-cast"
          label="Cast"
          help="Shows Google Cast in the video player."
          checked={settings.application.enable_cast}
          onSave={value => saveApplicationSetting('application', 'enable_cast', value)}
        />
      )}
      {admin && (
        <>
          <ApiTokenSetting />
          <SettingsRow label="Users" help="Users, permissions and passwords.">
            <Button variant="outline" size="sm" asChild>
              <a href="/admin/">Admin interface</a>
            </Button>
          </SettingsRow>
        </>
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
          {admin && <Backups schedules={schedules} />}
          <LibrarySettings schedules={schedules} />
        </>
      }
      right={
        <>
          <InterfaceSettings />
          <Application admin={admin} />
          {admin && (
            <SettingsGroup title="Notifications">
              <SettingsNotifications />
            </SettingsGroup>
          )}
        </>
      }
    />
  );
}

export default function SettingsSystem() {
  if (useCanManageApp()) return <ManagedSystem />;
  return (
    <div className="max-w-2xl">
      <InterfaceSettings />
    </div>
  );
}
