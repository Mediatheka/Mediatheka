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
// Per-channel override names; the global scope maps the same names onto application settings.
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

// One configuration form for a channel (`scope="channel"`, values are the channel's overrides)
// and for new subscriptions (`scope="global"`, values are the application defaults).
export function ChannelConfiguration({
  scope,
  channelName,
  values,
  initialPreset,
  initialKeepLatest,
  pending: operationPending,
  error,
  overwrite,
  applyPreset,
}: {
  scope: 'channel' | 'global';
  channelName?: string;
  values: ConfigValues;
  // global scope: stored default preset; channel scope derives it from the overrides
  initialPreset?: ChannelPreset;
  initialKeepLatest?: number | null;
  pending: boolean;
  error: string;
  overwrite: (field: string, value: ConfigValue) => Promise<boolean>;
  applyPreset: (choice: PresetChoice) => Promise<boolean>;
}) {
  const global = scope === 'global';
  const derived = derivePreset(values as Record<string, unknown>);
  const startPreset = initialPreset ?? derived.preset;
  const { confirm, dialog } = useConfirm();
  const [confirming, setConfirming] = useState(false);
  const pending = operationPending || confirming;
  const [mode, setMode] = useState<ChannelPreset>(startPreset);
  const [format, setFormat] = useState(values.download_format ?? '');
  const [sizes, setSizes] = useState(SIZE_KEYS.map(key => values[key]?.toString() ?? ''));
  const [filter, setFilter] = useState(values.auto_ignore_filter ?? '');
  const startWindow = global ? initialKeepLatest : values.rolling_window_size;
  const [rolling, setRolling] = useState(startWindow?.toString() ?? '');
  const [savedRolling, setSavedRolling] = useState(rolling);
  const [saveMessage, setSaveMessage] = useState('');
  const [sponsor, setSponsor] = useState<boolean | null>(values.integrate_sponsorblock ?? null);
  const [validationError, setValidationError] = useState('');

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
    if (!global && choice.preset === 'archive_all') {
      setRolling('');
      setSavedRolling('');
    }
    setSaveMessage('Saved');
  };

  return (
    <Card className="space-y-3 p-4">
      {dialog}
      <h2 className="font-semibold">
        {global ? 'Default for new subscriptions' : 'Configuration'}
      </h2>
      <p className="text-sm text-muted-foreground">
        {global
          ? 'New subscriptions without an explicit choice get this preset. The fields below are the global values every channel falls back to.'
          : 'Blank numeric and format fields reset to global settings.'}
      </p>
      <fieldset className="space-y-2" disabled={pending}>
        <legend className="font-medium">Preset</legend>
        {PRESETS.map(name => (
          <label key={name} className="flex items-center gap-2">
            <input
              type="radio"
              name={`${scope}-preset`}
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
            Keeps every regular video: no rolling window. Shorts and streams stay under their own
            page sizes. Subscription scans keep picking up new uploads
            {global ? '.' : ', and all existing regular videos are queued once.'}
          </p>
          <Button
            variant="default"
            disabled={pending}
            onClick={() =>
              void (global
                ? apply({ preset: 'archive_all' })
                : guarded(
                    'Archive all videos?',
                    'Disables the rolling window and queues every regular video of this channel once. Ignored videos stay skipped; downloads start automatically only if autostart is on.',
                    'Archive all',
                    () => apply({ preset: 'archive_all' }),
                  ))
            }
          >
            {global ? 'Save default preset' : 'Apply Archive all'}
          </Button>
        </>
      )}
      {mode === 'custom' && global && (
        <Button
          variant="default"
          disabled={pending}
          onClick={() => void apply({ preset: 'custom' })}
        >
          Save default preset
        </Button>
      )}
      {mode === 'custom' && !global && (
        <p className="text-sm">Custom keeps the fields below exactly as saved.</p>
      )}
      {(mode === 'keep_latest' || (mode === 'custom' && !global)) && (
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
          {!global && <p>{resultText(rolling, mode, channelName)}</p>}
          <div className="flex gap-2">
            <Button
              variant="default"
              disabled={pending}
              onClick={async () => {
                if (pending) return;
                const value = rolling;
                if (global) {
                  try {
                    const n = channelNumber(value, 1) ?? DEFAULT_KEEP_LATEST;
                    setValidationError('');
                    setSaveMessage('');
                    await apply({ preset: 'keep_latest', keep_latest: n });
                    setRolling(String(n));
                    setSavedRolling(String(n));
                  } catch (caught) {
                    setValidationError(errorMessage(caught, 'Invalid number'));
                  }
                  return;
                }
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
              {global ? 'Save default preset' : 'Save rolling window'}
            </Button>
            {!global && (
              <Button
                variant="outline"
                disabled={pending}
                onClick={() => {
                  void saveNumber('rolling_window_size', '');
                }}
              >
                Reset (disable)
              </Button>
            )}
            <Button variant="outline" disabled={pending} onClick={() => setRolling(savedRolling)}>
              Cancel
            </Button>
          </div>
        </>
      )}
      {(mode === 'custom' || global) && (
        <>
          <label>
            Download format
            <Input value={format} disabled={pending} onChange={e => setFormat(e.target.value)} />
            <div className="flex gap-2">
              <Button
                variant="default"
                disabled={pending}
                onClick={() => void overwrite('download_format', format || null)}
              >
                Save
              </Button>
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
              <Button
                variant="outline"
                disabled={pending}
                onClick={() => setFormat(values.download_format ?? '')}
              >
                Cancel
              </Button>
            </div>
          </label>
          {!global && (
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
          )}
          <label>
            SponsorBlock{global ? '' : ' override'}
            <NativeSelect
              disabled={pending}
              value={sponsor === null ? '' : String(sponsor)}
              onChange={e => {
                const value = e.target.value === '' ? null : e.target.value === 'true';
                setSponsor(value);
                void overwrite('integrate_sponsorblock', value);
              }}
            >
              {!global && <option value="">Use global setting</option>}
              <option value="true">Enabled</option>
              <option value="false">Disabled</option>
            </NativeSelect>
          </label>
          <h3 className="font-medium">
            Page Size {global ? 'Defaults' : 'Overrides'} (0 disables type)
          </h3>
          {['Videos', 'Shorts', 'Live streams'].map((name, i) => (
            <label key={name}>
              {name}
              <Input
                type="number"
                min="0"
                value={sizes[i]}
                disabled={pending}
                onChange={e => setSizes(list => list.map((v, n) => (n === i ? e.target.value : v)))}
              />
              <div className="flex gap-2">
                <Button
                  variant="default"
                  disabled={pending}
                  onClick={() => saveNumber(SIZE_KEYS[i], sizes[i])}
                >
                  Save
                </Button>
                {!global && (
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
                )}
                <Button
                  variant="outline"
                  disabled={pending}
                  onClick={() =>
                    setSizes(list =>
                      list.map((v, n) => (n === i ? (values[SIZE_KEYS[i]]?.toString() ?? '') : v)),
                    )
                  }
                >
                  Cancel
                </Button>
              </div>
            </label>
          ))}
          {!global && (
            <>
              <label>
                Title auto-ignore filter
                <Textarea
                  className="w-full rounded border bg-transparent p-2"
                  rows={4}
                  value={filter}
                  disabled={pending}
                  onChange={e => setFilter(e.target.value)}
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
                  variant="default"
                  disabled={pending}
                  onClick={() => void overwrite('auto_ignore_filter', filter || null)}
                >
                  Save title filter
                </Button>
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
                <Button
                  variant="outline"
                  disabled={pending}
                  onClick={() => setFilter(values.auto_ignore_filter ?? '')}
                >
                  Cancel
                </Button>
              </div>
            </>
          )}
        </>
      )}
      {saveMessage && <p role="status">{saveMessage}</p>}
      {validationError && <p role="alert">{validationError}</p>}
      {error && <p role="alert">{error}</p>}
    </Card>
  );
}
