import { useEffect, useState } from 'react';
import type { ScheduleResponseType } from '../../api/loader/loadSchedule';
import { objectData, requestJson, settingsError } from './settings';

type Schedules = {
  tasks: ScheduleResponseType;
  channelChecks: string;
  zone: string;
};

function validateSchedules(value: unknown): ScheduleResponseType {
  if (
    !Array.isArray(value) ||
    !value.every(
      item =>
        item &&
        typeof item.name === 'string' &&
        typeof item.schedule === 'string' &&
        (item.last_run_at === null || typeof item.last_run_at === 'string') &&
        (item.last_done_at === null || typeof item.last_done_at === 'string') &&
        item.config &&
        !Array.isArray(item.config) &&
        typeof item.config === 'object' &&
        ['days', 'rotate'].every(
          key =>
            item.config[key] === undefined ||
            (Number.isSafeInteger(item.config[key]) && item.config[key] >= 0),
        ),
    )
  )
    throw new Error('Invalid schedules returned by server.');
  return value;
}

export function useSchedules() {
  const [data, setData] = useState<Schedules>();
  const [error, setError] = useState('');
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    Promise.all([
      requestJson<unknown>('/api/task/schedule/', { signal: controller.signal }),
      requestJson<unknown>('/api/task/channel-checks/', { signal: controller.signal }),
    ])
      .then(([tasks, checks]) => {
        const record = objectData(checks);
        if (typeof record.schedule !== 'string' || typeof record.timezone !== 'string')
          throw new Error('Invalid channel schedule returned by server.');
        const schedules = {
          tasks: validateSchedules(tasks),
          channelChecks: record.schedule,
          zone: record.timezone,
        };
        if (controller.signal.aborted) return;
        setData(schedules);
        setError('');
      })
      .catch(caught => {
        if (!controller.signal.aborted) setError(settingsError(caught));
      });
    return () => controller.abort();
  }, [revision]);
  return { data, error, reload: () => setRevision(value => value + 1) };
}
