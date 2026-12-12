import { isoDateTime } from './settingsApplication';

export const weekdays = [
  'Monday',
  'Tuesday',
  'Wednesday',
  'Thursday',
  'Friday',
  'Saturday',
  'Sunday',
];

export const scheduleModes = {
  inherit: 'Use global setting',
  auto: 'Auto',
  daily: 'Daily',
  weekly: 'Weekly',
  custom: 'Custom',
  off: 'Off',
} as const;

type ScheduleMode = keyof typeof scheduleModes;

export function scheduleDraft(schedule: string) {
  const cron = schedule.startsWith('custom:') ? schedule.slice(7) : schedule;
  const [minute, hour, day] = cron.trim().split(/\s+/);
  const preset =
    !schedule.startsWith('custom:') &&
    /^[0-9]{1,2}$/.test(minute) &&
    Number(minute) < 60 &&
    /^[0-9]{1,2}$/.test(hour) &&
    Number(hour) < 24;
  const mode: ScheduleMode =
    schedule === 'inherit' || schedule === 'auto' || schedule === 'off'
      ? schedule
      : preset && day === '*'
        ? 'daily'
        : preset && /^[0-7]$/.test(day)
          ? 'weekly'
          : 'custom';
  return {
    mode,
    time: preset ? `${hour.padStart(2, '0')}:${minute.padStart(2, '0')}` : '08:00',
    weekday: /^[0-7]$/.test(day) ? String(Number(day) % 7) : '1',
    cron: ['auto', 'off', 'inherit'].includes(schedule) ? '' : cron,
  };
}

export function scheduleValue({ mode, time, weekday, cron }: ReturnType<typeof scheduleDraft>) {
  if (mode === 'custom') return `custom:${cron.trim()}`;
  if (mode !== 'daily' && mode !== 'weekly') return mode;
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(time)) return '';
  const [hour, minute] = time.split(':').map(Number);
  return `${minute} ${hour} ${mode === 'daily' ? '*' : weekday}`;
}

export function scheduleTimestamp(value: string | null | undefined): string {
  if (!value) return 'Never';
  return isoDateTime(value);
}

/** One-line description of a stored schedule. */
/** @public Loaded by new-settings.mjs through VM. */
export function scheduleSummary(schedule: string): string {
  const { mode, time, weekday, cron } = scheduleDraft(schedule);
  if (mode === 'daily') return `Daily ${time}`;
  if (mode === 'weekly') return `${weekdays[(Number(weekday) + 6) % 7]} ${time}`;
  if (mode === 'custom') return `Custom ${cron}`;
  return scheduleModes[mode];
}

export function schedulePayload(schedule: string, key?: 'days' | 'rotate', value?: string) {
  const cron = schedule.trim();
  if (!cron) throw new Error('Enter a valid schedule.');
  if (!['auto', 'off', 'inherit'].includes(cron)) {
    const fields = cron
      .replace(/^custom:/, '')
      .trim()
      .split(/\s+/);
    if (fields.length !== 3 || !/^\d+$/.test(fields[0]) || Number(fields[0]) > 59)
      throw new Error('Use minute (0–59), hour, weekday; for example 0 15 *.');
  }
  return key ? { schedule: cron, ...scheduleConfig(key, value) } : { schedule: cron };
}

export function scheduleConfig(key: 'days' | 'rotate', value?: string) {
  if (!value || !/^\d+$/.test(value) || !Number.isSafeInteger(Number(value)))
    throw new Error('Enter a non-negative whole number.');
  return { config: { [key]: Number(value) } };
}

/** The ID of the settings row that edits a schedule, which the Activity page links to. */
export function scheduleAnchor(name: string): string {
  return `schedule-${name}`;
}
