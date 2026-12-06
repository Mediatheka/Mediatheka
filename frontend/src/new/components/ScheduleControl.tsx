import { useState } from 'react';
import { Input } from '../ui/input';
import { NativeSelect } from '../ui/native-select';
import { scheduleDraft, scheduleValue, scheduleModes, weekdays } from '../lib/settingsSchedule';

type Draft = ReturnType<typeof scheduleDraft>;

/**
 * Inline schedule editor that saves as you go: choosing a mode or weekday saves at once, a
 * time or cron expression saves on Enter or when focus leaves. Escape restores the stored value.
 */
export function ScheduleControl({
  label,
  schedule,
  onSave,
  zone,
  scope,
  disabled,
}: {
  label: string;
  schedule: string;
  onSave: (value: string) => void;
  zone: string;
  scope: 'fixed' | 'global' | 'channel';
  disabled: boolean;
}) {
  const [stored, setStored] = useState(schedule);
  const [draft, setDraft] = useState<Draft>(() => scheduleDraft(schedule));
  if (stored !== schedule) {
    setStored(schedule);
    setDraft(scheduleDraft(schedule));
  }
  function commit(next: Draft) {
    setDraft(next);
    if (next.mode === 'custom' && !next.cron.trim()) return;
    const value = scheduleValue(next);
    if (value && value !== schedule) onSave(value);
  }
  const reset = () => setDraft(scheduleDraft(schedule));
  const textKeys = (event: React.KeyboardEvent<HTMLInputElement>) => {
    if (event.key === 'Enter' && !event.nativeEvent.isComposing) commit(draft);
    if (event.key === 'Escape') reset();
  };
  const timeValid = /^([01]\d|2[0-3]):[0-5]\d$/.test(draft.time);
  return (
    <div className="flex flex-wrap items-center gap-2">
      <NativeSelect
        size="sm"
        aria-label={`${label} schedule`}
        disabled={disabled}
        value={draft.mode}
        onChange={event => {
          const mode = event.target.value;
          if (Object.hasOwn(scheduleModes, mode)) commit({ ...draft, mode: mode as Draft['mode'] });
        }}
      >
        {Object.entries(scheduleModes)
          .filter(([mode]) => mode !== 'inherit' || scope === 'channel')
          .filter(([mode]) => mode !== 'auto' || scope !== 'fixed')
          .map(([mode, text]) => (
            <option key={mode} value={mode}>
              {text}
            </option>
          ))}
      </NativeSelect>
      {draft.mode === 'weekly' && (
        <NativeSelect
          size="sm"
          aria-label={`${label} weekday`}
          disabled={disabled}
          value={draft.weekday}
          onChange={event => commit({ ...draft, weekday: event.target.value })}
        >
          {weekdays.map((day, index) => (
            <option key={day} value={(index + 1) % 7}>
              {day}
            </option>
          ))}
        </NativeSelect>
      )}
      {(draft.mode === 'daily' || draft.mode === 'weekly') && (
        <Input
          aria-label={`${label} time (HH:MM, ${zone})`}
          title={`HH:MM, ${zone}`}
          className="h-8 w-20 tabular-nums"
          inputMode="numeric"
          autoComplete="off"
          disabled={disabled}
          aria-invalid={!timeValid || undefined}
          value={draft.time}
          onChange={event => setDraft({ ...draft, time: event.target.value })}
          onBlur={() => timeValid && commit(draft)}
          onKeyDown={textKeys}
        />
      )}
      {draft.mode === 'custom' && (
        <Input
          aria-label={`${label} cron (minute hour weekday, ${zone}; Sunday is 0)`}
          title={`minute hour weekday, ${zone}; Sunday is 0`}
          className="h-8 w-36 font-mono"
          autoComplete="off"
          maxLength={121}
          placeholder="0 15 *"
          disabled={disabled}
          value={draft.cron}
          onChange={event => setDraft({ ...draft, cron: event.target.value })}
          onBlur={() => commit(draft)}
          onKeyDown={textKeys}
        />
      )}
    </div>
  );
}
