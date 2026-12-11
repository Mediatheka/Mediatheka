import type { ReactNode } from 'react';
import type { ScheduleResponseType } from '../../api/loader/loadSchedule';
import { requestJson } from '../lib/settings';
import { useRowSave } from '../lib/settingsRow';
import { scheduleConfig, schedulePayload, scheduleTimestamp } from '../lib/settingsSchedule';
import { ScheduleControl } from './ScheduleControl';
import { SettingsRow, TextField } from './SettingsRows';

/** A schedule edited in place; every change saves on its own. */
export function ScheduleRow({
  label,
  help,
  scope,
  endpoint,
  schedule,
  task,
  config,
  zone,
  reload,
  children,
}: {
  label: string;
  help?: ReactNode;
  scope: 'fixed' | 'global';
  endpoint: string;
  schedule: string;
  task?: ScheduleResponseType[number];
  config?: { key: 'days' | 'rotate'; label: string; unit: string };
  zone: string;
  reload: () => void;
  children?: ReactNode;
}) {
  const row = useRowSave(label);
  const configRow = useRowSave(config?.label ?? label);
  const stored = config ? task?.config[config.key] : undefined;
  const post = async (body: object) => {
    await requestJson(endpoint, { method: 'POST', body: JSON.stringify(body) });
    reload();
  };
  return (
    <SettingsRow
      label={label}
      help={help}
      // last_run_at moves when a schedule is saved; last_done_at is the last run the task history knows.
      detail={task?.last_done_at ? `last run ${scheduleTimestamp(task.last_done_at)}` : undefined}
      states={[row.state, configRow.state]}
    >
      {children}
      <ScheduleControl
        label={label}
        scope={scope}
        zone={zone}
        schedule={schedule}
        disabled={row.state.phase === 'saving'}
        onSave={value => {
          let body: object;
          try {
            body = schedulePayload(value);
          } catch (caught) {
            row.fail(caught instanceof Error ? caught.message : 'Invalid schedule.');
            return;
          }
          void row.run(() => post(body));
        }}
      />
      {config && schedule !== 'off' && (
        <span className="flex items-center gap-2">
          <TextField
            id={`${endpoint}-${config.key}`}
            label={config.label}
            numeric
            row={configRow}
            value={String(stored ?? '')}
            parse={value => scheduleConfig(config.key, value)}
            onSave={post}
          />
          <span className="text-sm text-muted-foreground">{config.unit}</span>
        </span>
      )}
    </SettingsRow>
  );
}

/** Schedule of one periodic task. */
export function TaskScheduleRow({
  name,
  tasks,
  ...props
}: {
  name: string;
  tasks: ScheduleResponseType;
} & Omit<Parameters<typeof ScheduleRow>[0], 'scope' | 'endpoint' | 'schedule' | 'task'>) {
  const task = tasks.find(item => item.name === name);
  return (
    <ScheduleRow
      {...props}
      scope="fixed"
      endpoint={`/api/task/schedule/${name}/`}
      schedule={task?.schedule ?? 'off'}
      task={task}
    />
  );
}
