import { useState, type FormEvent, type ReactNode } from 'react';
import type { ScheduleResponseType } from '../../api/loader/loadSchedule';
import { requestJson, settingsError } from '../lib/settings';
import { useRowSave } from '../lib/settingsRow';
import {
  scheduleConfig,
  schedulePayload,
  scheduleSummary,
  scheduleTimestamp,
} from '../lib/settingsSchedule';
import { Button } from '../ui/button';
import { Input } from '../ui/input';
import { Popover, PopoverContent, PopoverTrigger } from '../ui/popover';
import { ScheduleControl } from './ScheduleControl';
import { SettingsRow } from './SettingsRows';

/** Schedule summary with its editor in a popover. */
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
  config?: { key: 'days' | 'rotate'; label: string; summary: (value: number) => string };
  zone: string;
  reload: () => void;
  children?: ReactNode;
}) {
  const row = useRowSave(label);
  const stored = config ? task?.config[config.key] : undefined;
  const storedText = String(stored ?? '');
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState(schedule);
  const [number, setNumber] = useState(storedText);
  const [error, setError] = useState('');
  const [pending, setPending] = useState(false);
  async function save(event: FormEvent) {
    event.preventDefault();
    event.stopPropagation();
    if (pending) return;
    const numberChanged = !!config && number !== storedText;
    if (draft === schedule && !numberChanged) {
      setOpen(false);
      return;
    }
    setPending(true);
    setError('');
    try {
      const body =
        draft === schedule && config
          ? scheduleConfig(config.key, number)
          : schedulePayload(draft, numberChanged ? config?.key : undefined, number);
      await requestJson(endpoint, { method: 'POST', body: JSON.stringify(body) });
      setOpen(false);
      void row.run(async () => reload());
    } catch (caught) {
      setError(settingsError(caught));
    } finally {
      setPending(false);
    }
  }
  const detail = [
    scheduleSummary(schedule),
    config && stored !== undefined && config.summary(stored),
    task && `last run ${scheduleTimestamp(task.last_run_at)}`,
  ]
    .filter(Boolean)
    .join(' · ');
  return (
    <SettingsRow label={label} help={help} detail={detail} states={[row.state]}>
      {children}
      <Popover
        open={open}
        onOpenChange={next => {
          if (next) {
            setDraft(schedule);
            setNumber(storedText);
            setError('');
          }
          setOpen(next);
        }}
      >
        <PopoverTrigger asChild>
          <Button variant="outline" size="sm" aria-label={`Edit ${label}`}>
            Edit
          </Button>
        </PopoverTrigger>
        <PopoverContent align="end" aria-label={`Edit ${label}`}>
          <form className="space-y-3" onSubmit={event => void save(event)}>
            <ScheduleControl
              scope={scope}
              zone={zone}
              schedule={draft}
              onChange={setDraft}
              disabled={pending}
            />
            {config && (
              <label className="grid gap-1 text-sm">
                {config.label}
                <Input
                  inputMode="numeric"
                  value={number}
                  disabled={pending}
                  onChange={event => setNumber(event.target.value)}
                />
              </label>
            )}
            {error && (
              <p role="alert" className="text-sm">
                {error}
              </p>
            )}
            <Button variant="default" size="sm" type="submit" disabled={pending}>
              {pending ? 'Saving…' : 'Save schedule'}
            </Button>
          </form>
        </PopoverContent>
      </Popover>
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
