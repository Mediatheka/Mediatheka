import { useState } from 'react';
import { useConfirm } from './useConfirm';
import { Button } from '../ui/button';
import { Card } from '../ui/card';
import { Checkbox } from '../ui/checkbox';
import { Input } from '../ui/input';
import { NativeSelect } from '../ui/native-select';
import { Textarea } from '../ui/textarea';
import { channelNumber, errorMessage } from '../videoMetadata';
import {
  DEFAULT_KEEP_LATEST,
  PRESET_LABELS,
  derivePreset,
  type ChannelPreset,
  type PresetChoice,
} from '../lib/channelPresets';

export type ConfigValue = string | boolean | number | null;
export type ConfigValues = {
  rolling_window_size?: number | null;
  download_format?: string | null;
  integrate_sponsorblock?: boolean | null;
  index_playlists?: boolean | null;
  auto_ignore_filter?: string | null;
  subscriptions_channel_size?: number | null;
  subscriptions_shorts_channel_size?: number | null;
  subscriptions_live_channel_size?: number | null;
};

const SIZE_KEYS = [
  'subscriptions_channel_size',
  'subscriptions_shorts_channel_size',
  'subscriptions_live_channel_size',
] as const;
const PRESETS: ChannelPreset[] = ['archive_all', 'keep_latest', 'custom'];

// Plain-language outcome of the window draft; invalid drafts are reported on save.
function resultText(draft: string, mode: ChannelPreset, channelName?: string) {
  const name = channelName || 'this channel';
  const value = draft.trim() || (mode === 'keep_latest' ? String(DEFAULT_KEEP_LATEST) : '');
  if (!value)
    return (
      <>
        <strong>Result:</strong> No rolling window. Every regular video of {name} is kept.
      </>
    );
  if (!/^[1-9]\d*$/.test(value)) return null;
  return (
    <>
      <strong>Result:</strong> Keeps the <strong>{value}</strong> latest regular videos of {name}{' '}
      and deletes older ones. Videos in subscribed playlists are kept regardless.
    </>
  );
}

// Values are the channel's overrides; blank ones fall back to the application settings.
export function ChannelConfiguration({
  channelName,
  values,
  pending: operationPending,
  error,
  overwrite,
  applyPreset,
}: {
  channelName?: string;
  values: ConfigValues;
  pending: boolean;
  error: string;
  overwrite: (field: string, value: ConfigValue) => Promise<boolean>;
  applyPreset: (choice: PresetChoice) => Promise<boolean>;
}) {
  const derived = derivePreset(values as Record<string, unknown>);
  const { confirm, dialog } = useConfirm();
  const [confirming, setConfirming] = useState(false);
  const pending = operationPending || confirming;
  const [mode, setMode] = useState<ChannelPreset>(derived.preset);
  const [format, setFormat] = useState(values.download_format ?? '');
  const [sizes, setSizes] = useState(SIZE_KEYS.map(key => values[key]?.toString() ?? ''));
  const [filter, setFilter] = useState(values.auto_ignore_filter ?? '');
  const [rolling, setRolling] = useState(values.rolling_window_size?.toString() ?? '');
  const [savedRolling, setSavedRolling] = useState(rolling);
  const [saveMessage, setSaveMessage] = useState('');
  const [sponsor, setSponsor] = useState<boolean | null>(values.integrate_sponsorblock ?? null);
  const [validationError, setValidationError] = useState('');

  // Text fields save on Enter or when focus leaves; Escape restores the stored value.
  const commitKeys =
    (commit: () => void, restore: () => void) =>
    (event: React.KeyboardEvent<HTMLInputElement | HTMLTextAreaElement>) => {
      if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
        event.preventDefault();
        commit();
      }
      if (event.key === 'Escape') restore();
    };
  const saveFormat = () => {
    if (format !== (values.download_format ?? ''))
      void overwrite('download_format', format || null);
  };
  const saveSize = (i: number) => {
    if (sizes[i] !== (values[SIZE_KEYS[i]]?.toString() ?? ''))
      void saveNumber(SIZE_KEYS[i], sizes[i]);
  };
  const saveFilter = () => {
    if (filter !== (values.auto_ignore_filter ?? ''))
      void overwrite('auto_ignore_filter', filter || null);
  };
  const saveNumber = async (key: string, value: string) => {
    try {
      const number = channelNumber(value, key === 'rolling_window_size' ? 1 : 0);
      setValidationError('');
      setSaveMessage('');
      if (await overwrite(key, number)) {
        if (key === 'rolling_window_size') {
          setSavedRolling(number?.toString() ?? '');
          setRolling(number?.toString() ?? '');
        }
        setSaveMessage('Saved');
      }
    } catch (caught) {
      setValidationError(errorMessage(caught, 'Invalid number'));
    }
  };
  const guarded = async (
    title: string,
    description: string,
    actionLabel: string,
    run: () => Promise<unknown>,
  ) => {
    if (pending) return;
    setConfirming(true);
    try {
      if (await confirm({ title, description, actionLabel })) await run();
    } finally {
      setConfirming(false);
    }
  };
  const apply = async (choice: PresetChoice) => {
    setValidationError('');
    setSaveMessage('');
    if (!(await applyPreset(choice))) return;
    // Archive all clears the stored window; drop the draft and saved copy of it so Custom
    // neither shows nor re-saves the old value.
    if (choice.preset === 'archive_all') {
      setRolling('');
      setSavedRolling('');
    }
    setSaveMessage('Saved');
  };

  return (
    <Card className="space-y-3 p-4">
      {dialog}
      <h2 className="font-semibold">Configuration</h2>
      <p className="text-sm text-muted-foreground">
        Blank numeric and format fields reset to global settings.
      </p>
      <fieldset className="space-y-2" disabled={pending}>
        <legend className="font-medium">Preset</legend>
        {PRESETS.map(name => (
          <label key={name} className="flex items-center gap-2">
            <input
              type="radio"
              name="channel-preset"
              value={name}
              checked={mode === name}
              onChange={() => {
                setMode(name);
                // Keep latest shows its real default, not a placeholder.
                if (name === 'keep_latest' && !rolling) setRolling(String(DEFAULT_KEEP_LATEST));
              }}
            />
            {PRESET_LABELS[name]}
          </label>
        ))}
      </fieldset>
      {mode === 'archive_all' && (
        <>
          <p className="text-sm">
            Keeps every regular video: no rolling window. Shorts and live streams follow their own
            settings. Subscription scans keep picking up new uploads, and all existing regular
            videos are queued once.
          </p>
          <Button
            variant="default"
            disabled={pending}
            onClick={() =>
              void guarded(
                'Archive all videos?',
                'Disables the rolling window and queues every regular video of this channel once. Ignored videos stay skipped; downloads start automatically only if autostart is on.',
                'Archive all',
                () => apply({ preset: 'archive_all' }),
              )
            }
          >
            Apply Archive all
          </Button>
        </>
      )}
      {mode === 'custom' && (
        <p className="text-sm">Custom keeps the fields below exactly as saved.</p>
      )}
      {mode !== 'archive_all' && (
        <>
          <label>
            Rolling window (regular videos to keep)
            <p>Persisted policy: {savedRolling || 'Disabled'}</p>
            <Input
              inputMode="numeric"
              value={rolling}
              disabled={pending}
              onChange={e => setRolling(e.target.value)}
            />
          </label>
          <p>{resultText(rolling, mode, channelName)}</p>
          <div className="flex gap-2">
            <Button
              variant="default"
              disabled={pending}
              onClick={async () => {
                if (pending) return;
                const value = rolling;
                // Keep latest never disables: blank means the default. Custom keeps blank
                // as "no window"; Reset is the explicit way to disable.
                const draft = value || (mode === 'keep_latest' ? String(DEFAULT_KEEP_LATEST) : '');
                setConfirming(true);
                try {
                  if (
                    !draft ||
                    (await confirm({
                      title: 'Save rolling window?',
                      description:
                        'Future subscription scans permanently delete older regular videos of this channel, watched or not. Videos in subscribed playlists are kept.',
                      actionLabel: 'Save rolling window',
                    }))
                  )
                    await saveNumber('rolling_window_size', draft);
                } finally {
                  setConfirming(false);
                }
              }}
            >
              Save rolling window
            </Button>

            <Button
              variant="outline"
              disabled={pending}
              onClick={() => {
                void saveNumber('rolling_window_size', '');
              }}
            >
              Reset (disable)
            </Button>
            <Button variant="outline" disabled={pending} onClick={() => setRolling(savedRolling)}>
              Cancel
            </Button>
          </div>
        </>
      )}
      {mode === 'custom' && (
        <>
          <label>
            Download format
            <div className="flex gap-2">
              <Input
                value={format}
                disabled={pending}
                onChange={e => setFormat(e.target.value)}
                onBlur={saveFormat}
                onKeyDown={commitKeys(saveFormat, () => setFormat(values.download_format ?? ''))}
              />
              <Button
                variant="outline"
                disabled={pending}
                onClick={() => {
                  void overwrite('download_format', null).then(ok => {
                    if (ok) setFormat('');
                  });
                }}
              >
                Reset
              </Button>
            </div>
          </label>

          <>
            <label className="flex gap-2">
              Index playlists
              <Checkbox
                checked={values.index_playlists ?? false}
                disabled={pending}
                onCheckedChange={checked => void overwrite('index_playlists', checked === true)}
              />
            </label>
            <Button
              variant="outline"
              disabled={pending}
              onClick={() => void overwrite('index_playlists', null)}
            >
              Reset playlist indexing
            </Button>
          </>
          <label>
            SponsorBlock override
            <NativeSelect
              disabled={pending}
              value={sponsor === null ? '' : String(sponsor)}
              onChange={e => {
                const value = e.target.value === '' ? null : e.target.value === 'true';
                setSponsor(value);
                void overwrite('integrate_sponsorblock', value);
              }}
            >
              <option value="">Use global setting</option>
              <option value="true">Enabled</option>
              <option value="false">Disabled</option>
            </NativeSelect>
          </label>
          <h3 className="font-medium">
            Newest uploads per check (blank uses the global setting, 0 is off)
          </h3>
          {['Videos', 'Shorts', 'Live streams'].map((name, i) => (
            <label key={name}>
              {name}
              <div className="flex gap-2">
                <Input
                  type="number"
                  min="0"
                  value={sizes[i]}
                  disabled={pending}
                  onChange={e =>
                    setSizes(list => list.map((v, n) => (n === i ? e.target.value : v)))
                  }
                  onBlur={() => saveSize(i)}
                  onKeyDown={commitKeys(
                    () => saveSize(i),
                    () =>
                      setSizes(list =>
                        list.map((v, n) =>
                          n === i ? (values[SIZE_KEYS[i]]?.toString() ?? '') : v,
                        ),
                      ),
                  )}
                />
                <Button
                  variant="outline"
                  disabled={pending}
                  onClick={() => {
                    void overwrite(SIZE_KEYS[i], null).then(ok => {
                      if (ok) setSizes(list => list.map((v, n) => (n === i ? '' : v)));
                    });
                  }}
                >
                  Reset
                </Button>
              </div>
            </label>
          ))}

          <>
            <label>
              Title auto-ignore filter
              <Textarea
                className="w-full rounded border bg-transparent p-2"
                rows={4}
                value={filter}
                disabled={pending}
                onChange={e => setFilter(e.target.value)}
                onBlur={saveFilter}
                onKeyDown={commitKeys(saveFilter, () => setFilter(values.auto_ignore_filter ?? ''))}
              />
            </label>
            <p>
              Matching titles ignored before download. Use a{' '}
              <a
                className="underline"
                href="https://docs.python.org/3/library/re.html"
                target="_blank"
                rel="noopener noreferrer"
              >
                Python regular expression
              </a>
              . Leave blank to disable. Already downloaded videos stay unchanged.
            </p>
            <div className="flex gap-2">
              <Button
                variant="outline"
                disabled={pending}
                onClick={() => {
                  setFilter('');
                  void overwrite('auto_ignore_filter', null);
                }}
              >
                Disable title filter
              </Button>
            </div>
          </>
        </>
      )}
      {saveMessage && <p role="status">{saveMessage}</p>}
      {validationError && <p role="alert">{validationError}</p>}
      {error && <p role="alert">{error}</p>}
    </Card>
  );
}
