import { useEffect, type ReactNode } from 'react';
import type { ScheduleResponseType } from '../../api/loader/loadSchedule';
import { requestJson } from '../lib/settings';
import { useRowSave } from '../lib/settingsRow';
import {
  scheduleAnchor,
  scheduleConfig,
  schedulePayload,
  scheduleTimestamp,
} from '../lib/settingsSchedule';
import { ScheduleControl } from './ScheduleControl';
import { SettingsRow, TextField } from './SettingsRows';
import { plural } from '../lib/plural';

/** A schedule edited in place; every change saves on its own. */
export function ScheduleRow({
  id,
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
  /** The row's anchor, which the Activity page's Edit schedule links to. */
  id?: string;
  label: string;
  help?: ReactNode;
  scope: 'fixed' | 'global';
  endpoint: string;
  schedule: string;
  task?: ScheduleResponseType[number];
  /** unit: the word after the value, singular and plural ("1 day", "90 days"). */
  config?: { key: 'days' | 'rotate'; label: string; unit: readonly [one: string, other: string] };
  zone: string;
  reload: () => void;
  children?: ReactNode;
}) {
  const row = useRowSave(label);
  // The row appears once the schedules load, after the browser looked for the anchor of a link.
  useEffect(() => {
    if (!id || window.location.hash !== `#${id}`) return;
    const target = document.getElementById(id);
    if (!target) return;
    target.scrollIntoView();
    const highlight = {
      backgroundColor: 'color-mix(in srgb, var(--primary) 18%, transparent)',
      boxShadow: 'inset 3px 0 var(--primary)',
    };
    const reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    const flash = target.animate(
      [
        highlight,
        { ...highlight, offset: reduced ? 1 : 0.3 },
        { backgroundColor: 'transparent', boxShadow: 'none' },
      ],
      1600,
    );
    return () => flash.cancel();
  }, [id]);
  const configRow = useRowSave(config?.label ?? label);
  const stored = config ? task?.config[config.key] : undefined;
  const post = async (body: object) => {
    await requestJson(endpoint, { method: 'POST', body: JSON.stringify(body) });
    reload();
  };
  return (
    <SettingsRow
      id={id}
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
          <span className="text-sm text-muted-foreground">
            {plural(Number(stored ?? Number.NaN), ...config.unit)}
          </span>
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
      id={scheduleAnchor(name)}
      scope="fixed"
      endpoint={`/api/task/schedule/${name}/`}
      schedule={task?.schedule ?? 'off'}
      task={task}
    />
  );
}
