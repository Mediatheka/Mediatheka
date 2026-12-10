import { useState } from 'react';
import type { AppSettingsConfigType } from '../../api/loader/loadAppsettingsConfig';
import { saveApplicationSetting } from '../lib/settingsApplication';
import { useRowSave } from '../lib/settingsRow';
import { optionalWhole, whole } from '../lib/settingsValues';
import { PRESET_LABELS } from '../lib/channelPresets';
import { NativeSelect } from '../ui/native-select';
import { Switch } from '../ui/switch';
import { SettingsGroup, SettingsRow, TextField } from './SettingsRows';

function DefaultPreset({ preset, keepLatest }: { preset: string; keepLatest: number }) {
  const row = useRowSave('Default preset');
  const keep = useRowSave('Videos to keep');
  return (
    <SettingsRow
      label="Default preset"
      htmlFor="default-preset"
      help="New subscriptions without an explicit choice get this preset. Existing subscriptions keep theirs."
      states={[row.state, keep.state]}
    >
      <NativeSelect
        id="default-preset"
        value={preset}
        disabled={row.state.phase === 'saving'}
        onChange={event => {
          const next = event.target.value;
          void row.run(() => saveApplicationSetting('subscriptions', 'default_preset', next));
        }}
      >
        {Object.entries(PRESET_LABELS).map(([key, label]) => (
          <option key={key} value={key}>
            {label}
          </option>
        ))}
        {/* The retired custom default leaves a new subscription as it is: no window, nothing
            queued. Keep everything would queue and Keep latest would add a window, so neither may
            stand in for it; it shows as No default and stays stored until another is chosen. */}
        {!(preset in PRESET_LABELS) && (
          <option value={preset} disabled>
            No default
          </option>
        )}
      </NativeSelect>
      {preset === 'keep_latest' && (
        <>
          <TextField
            id="default-keep-latest"
            label="Videos to keep"
            numeric
            row={keep}
            value={String(keepLatest)}
            parse={draft => whole(draft, 1)}
            onSave={value => saveApplicationSetting('subscriptions', 'default_keep_latest', value)}
          />
          <span className="text-sm text-muted-foreground">videos</span>
        </>
      )}
    </SettingsRow>
  );
}

const DEFAULT_PER_CHECK = 50;

/** Stored as one number: 0 is off, blank is the whole channel. */
function UploadType({
  label,
  name,
  value,
}: {
  label: string;
  name: 'channel_size' | 'live_channel_size' | 'shorts_channel_size';
  value: number | null;
}) {
  const toggle = useRowSave(label);
  const size = useRowSave(`${label} per check`);
  const [lastSize, setLastSize] = useState<number | null>(value === 0 ? DEFAULT_PER_CHECK : value);
  const on = value !== 0;
  const save = (next: number | null) => saveApplicationSetting('subscriptions', name, next);
  return (
    <SettingsRow label={label} htmlFor={name} states={[toggle.state, size.state]}>
      {on && (
        <span className="flex items-center gap-2 text-sm text-muted-foreground">
          newest
          <TextField
            id={`${name}-count`}
            label={`Newest ${label.toLowerCase()} per check`}
            numeric
            row={size}
            className="w-16"
            placeholder="All"
            value={String(value ?? '')}
            parse={optionalWhole}
            onSave={save}
          />
          per check
        </span>
      )}
      <Switch
        id={name}
        checked={on}
        disabled={toggle.state.phase === 'saving' || size.state.phase === 'saving'}
        onCheckedChange={checked => {
          if (!checked) setLastSize(value);
          size.clear();
          void toggle.run(() => save(checked ? lastSize : 0));
        }}
      />
    </SettingsRow>
  );
}

export function SubscriptionSettings({
  subscriptions,
}: {
  subscriptions: AppSettingsConfigType['subscriptions'];
}) {
  const podcastDetection = useRowSave('Podcast detection');
  return (
    <>
      <SettingsGroup title="Subscriptions">
        <DefaultPreset
          preset={subscriptions.default_preset}
          keepLatest={subscriptions.default_keep_latest}
        />
        <SettingsRow
          label="Podcast detection"
          htmlFor="podcast-detection"
          help="Use YouTube's podcast label to show podcasts in their own channel tab."
          states={[podcastDetection.state]}
        >
          <Switch
            id="podcast-detection"
            checked={subscriptions.podcast_detection ?? false}
            disabled={podcastDetection.state.phase === 'saving'}
            onCheckedChange={checked =>
              void podcastDetection.run(() =>
                saveApplicationSetting('subscriptions', 'podcast_detection', checked),
              )
            }
          />
        </SettingsRow>
      </SettingsGroup>
      <SettingsGroup
        title="Downloaded from channels"
        help="Each check looks at the newest uploads of a channel and queues those not archived yet. Raise the number if a channel can publish more between two checks; blank goes through the whole channel every time. Channels with Keep latest use their own number for videos, and channels can override all of this."
      >
        <UploadType label="Videos" name="channel_size" value={subscriptions.channel_size} />
        <UploadType
          label="Live streams"
          name="live_channel_size"
          value={subscriptions.live_channel_size}
        />
        <UploadType
          label="Shorts"
          name="shorts_channel_size"
          value={subscriptions.shorts_channel_size}
        />
      </SettingsGroup>
    </>
  );
}
