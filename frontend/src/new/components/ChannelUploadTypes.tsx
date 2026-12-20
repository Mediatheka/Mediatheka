import { useState } from 'react';
import { useApplicationSettings } from '../lib/useApplicationSettings';
import { useRowSave } from '../lib/settingsRow';
import { whole } from '../lib/settingsValues';
import { NativeSelect } from '../ui/native-select';
import { SettingsRow, TextField } from './SettingsRows';

const DEFAULT_PER_CHECK = 50;
const TYPES = [
  ['Videos', 'subscriptions_channel_size', 'channel_size', 'videos'],
  ['Shorts', 'subscriptions_shorts_channel_size', 'shorts_channel_size', 'shorts'],
  ['Live streams', 'subscriptions_live_channel_size', 'live_channel_size', 'streams'],
] as const;
type UploadKind = (typeof TYPES)[number][3];

type Key = (typeof TYPES)[number][1];
type Mode = 'global' | 'on' | 'off';

/** What the global setting does for a type: 0 is off, nothing set is the whole channel. */
function globalResult(value: number | null | undefined) {
  if (value === 0) return 'off';
  return value ? `newest ${value} per check` : 'everything per check';
}

/**
 * One upload type of a channel. Stored as one number like the global setting, where nothing stored
 * follows the global setting: so "on" always carries a number.
 */
function UploadType({
  label,
  name,
  value,
  inherited,
  known,
  save,
}: {
  label: string;
  name: Key;
  value: number | null;
  inherited: number | null | undefined;
  known: boolean;
  save: (field: Key, value: number | null) => Promise<unknown>;
}) {
  const choice = useRowSave(label);
  const size = useRowSave(`${label} per check`);
  const [lastSize, setLastSize] = useState(value || 0);
  const mode: Mode = value === null ? 'global' : value === 0 ? 'off' : 'on';
  const busy = choice.state.phase === 'saving' || size.state.phase === 'saving';
  return (
    <SettingsRow label={label} htmlFor={name} states={[choice.state, size.state]}>
      {mode === 'global' && known && (
        <span className="text-sm text-muted-foreground">{globalResult(inherited)}</span>
      )}
      {mode === 'on' && (
        <span className="flex shrink-0 items-center gap-2 text-sm whitespace-nowrap text-muted-foreground">
          <TextField
            id={`${name}-count`}
            label={`Newest ${label.toLowerCase()} per check`}
            numeric
            row={size}
            className="w-16"
            value={String(value)}
            parse={draft => whole(draft, 1)}
            onSave={next => save(name, next)}
          />
          per check
        </span>
      )}
      <NativeSelect
        id={name}
        disabled={busy}
        value={mode}
        onChange={event => {
          const next = event.target.value as Mode;
          if (next === mode) return;
          if (mode === 'on' && value) setLastSize(value);
          size.clear();
          const stored =
            next === 'global'
              ? null
              : next === 'off'
                ? 0
                : lastSize || inherited || DEFAULT_PER_CHECK;
          void choice.run(() => save(name, stored));
        }}
      >
        <option value="global">Use global setting</option>
        <option value="on">On</option>
        <option value="off">Off</option>
      </NativeSelect>
    </SettingsRow>
  );
}

export function ChannelUploadTypes({
  values,
  types,
  save,
}: {
  values: Partial<Record<Key, number | null>>;
  /** The upload types the channel's source has; all of them without it. */
  types?: readonly UploadKind[];
  save: (field: Key, value: number | null) => Promise<unknown>;
}) {
  const { settings } = useApplicationSettings();
  return (
    <>
      {TYPES.filter(([, , , kind]) => !types || types.includes(kind)).map(
        ([label, name, global]) => (
          <UploadType
            key={name}
            label={label}
            name={name}
            value={values[name] ?? null}
            inherited={settings?.subscriptions[global]}
            known={Boolean(settings)}
            save={save}
          />
        ),
      )}
    </>
  );
}
