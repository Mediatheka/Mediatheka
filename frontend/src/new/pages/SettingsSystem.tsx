import { DatabaseBackup } from 'lucide-react';
import useCanManageApp from '../../functions/useCanManageApp';
import useIsAdmin from '../../functions/useIsAdmin';
import { ApiTokenSetting } from '../components/ApiTokenSetting';
import { LibrarySettings } from '../components/LibrarySettings';
import { OriginSettings } from '../components/OriginSettings';
import { InterfaceSettings } from '../components/InterfaceSettings';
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

function CreateBackup() {
  const row = useRowSave('Create backup');
  return (
    <SettingsRow
      label="Create backup"
      help="Creates a native PostgreSQL backup in /cache/backup. Media files are not included. Protect downloaded dumps as sensitive data."
      states={[row.state]}
    >
      <Button
        variant="default"
        disabled={row.state.phase === 'saving'}
        onClick={() =>
          void row.run(
            () => requestJson('/api/appsettings/backup/', { method: 'POST' }),
            'Queued, progress is in the header',
          )
        }
      >
        <DatabaseBackup aria-hidden="true" />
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
            unit: 'kept',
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

function Application() {
  return (
    <SettingsGroup title="Application">
      <ApiTokenSetting />
      <OriginSettings />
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
          {admin && <Application />}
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
