import { useId, useState } from 'react';
import { Input } from '../ui/input';
import { NativeSelect } from '../ui/native-select';
import { scheduleDraft, scheduleValue, scheduleModes, weekdays } from '../lib/settingsSchedule';

export function ScheduleControl({
  schedule,
  onChange,
  zone,
  scope,
  disabled,
}: {
  schedule: string;
  onChange: (value: string) => void;
  zone: string;
  scope: 'fixed' | 'global' | 'channel';
  disabled: boolean;
}) {
  const [draft, setDraft] = useState(() => scheduleDraft(schedule));
  const hint = useId();
  function update(change: Partial<typeof draft>) {
    const next = { ...draft, ...change };
    setDraft(next);
    onChange(scheduleValue(next));
  }
  return (
    <fieldset disabled={disabled} className="space-y-2" aria-describedby={hint}>
      <legend className="sr-only">Schedule controls</legend>
      <label className="grid gap-1 text-sm">
        Schedule mode
        <NativeSelect
          value={draft.mode}
          onChange={event => {
            const mode = event.target.value;
            if (Object.hasOwn(scheduleModes, mode)) update({ mode: mode as typeof draft.mode });
          }}
        >
          {Object.entries(scheduleModes)
            .filter(([mode]) => mode !== 'inherit' || scope === 'channel')
            .filter(([mode]) => mode !== 'auto' || scope !== 'fixed')
            .map(([mode, label]) => (
              <option key={mode} value={mode}>
                {label}
              </option>
            ))}
        </NativeSelect>
      </label>
      {draft.mode === 'weekly' && (
        <label className="grid gap-1 text-sm">
          Weekday
          <NativeSelect
            value={draft.weekday}
            onChange={event => update({ weekday: event.target.value })}
          >
            {weekdays.map((day, index) => (
              <option key={day} value={(index + 1) % 7}>
                {day}
              </option>
            ))}
          </NativeSelect>
        </label>
      )}
      {(draft.mode === 'daily' || draft.mode === 'weekly') && (
        <label className="grid gap-1 text-sm">
          Time (HH:MM)
          <Input
            required
            pattern="([01][0-9]|2[0-3]):[0-5][0-9]"
            value={draft.time}
            onChange={event => update({ time: event.target.value })}
          />
        </label>
      )}
      {draft.mode === 'custom' && (
        <label className="grid gap-1 text-sm">
          Custom cron (minute hour weekday)
          <Input
            required
            maxLength={121}
            value={draft.cron}
            onChange={event => update({ cron: event.target.value })}
            placeholder="0 15 *"
          />
          <span className="text-muted-foreground">
            Minutes must be one integer (0–59); Sunday is 0.
          </span>
        </label>
      )}
      <p id={hint} className="text-sm text-muted-foreground">
        Scheduler time zone: {zone}
      </p>
    </fieldset>
  );
}
