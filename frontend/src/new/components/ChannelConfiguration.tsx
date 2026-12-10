import { Archive, CircleOff, Save, Undo2, X, type LucideIcon } from 'lucide-react';
import { useState, type ReactNode } from 'react';
import { useConfirm } from './useConfirm';
import { Button } from '../ui/button';
import { Input } from '../ui/input';
import { ChannelUploadTypes } from './ChannelUploadTypes';
import { FormatSettings } from './FormatSettings';
import { SelectSetting, SettingsGroup, SettingsRow } from './SettingsRows';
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

const PRESETS: ChannelPreset[] = ['archive_all', 'keep_latest', 'custom'];
const OVERRIDE_OPTIONS = [
  ['', 'Use global setting'],
  ['true', 'On'],
  ['false', 'Off'],
] as const;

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
  checks,
  actions,
}: {
  channelName?: string;
  values: ConfigValues;
  pending: boolean;
  error: string;
  overwrite: (field: string, value: ConfigValue) => Promise<boolean>;
  applyPreset: (choice: PresetChoice) => Promise<boolean>;
  /** The channel's check schedule, shown after what is archived. */
  checks?: ReactNode;
  /** Maintenance actions, shown last. */
  actions?: ReactNode;
}) {
  const derived = derivePreset(values as Record<string, unknown>);
  const { confirm, dialog } = useConfirm();
  const [confirming, setConfirming] = useState(false);
  const pending = operationPending || confirming;
  const [mode, setMode] = useState<ChannelPreset>(derived.preset);
  const [rolling, setRolling] = useState(values.rolling_window_size?.toString() ?? '');
  const [savedRolling, setSavedRolling] = useState(rolling);
  const [saveMessage, setSaveMessage] = useState('');
  const [validationError, setValidationError] = useState('');

  // Rows save on their own; the page-level alert carries the server's message.
  const saved = async (field: string, value: ConfigValue) => {
    if (!(await overwrite(field, value))) throw new Error('Could not save.');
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
    icon: LucideIcon,
    run: () => Promise<unknown>,
  ) => {
    if (pending) return;
    setConfirming(true);
    try {
      if (await confirm({ title, description, actionLabel, variant: 'default', icon })) await run();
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

  const override = (value: boolean | null | undefined) => (value == null ? '' : String(value));
  const parseOverride = (value: string) => (value === '' ? null : value === 'true');
  return (
    <div className="space-y-5">
      {dialog}
      {/* The order of the global settings: what is archived, when it is checked, how it is
          downloaded, then maintenance. SettingsColumns takes props, and the handler test only
          walks children. */}
      <div className="grid items-start gap-5 lg:grid-cols-2">
        <div className="min-w-0 space-y-5">
          <SettingsGroup title="Preset">
            <SettingsRow label="Preset">
              <fieldset className="flex flex-wrap items-center gap-x-4 gap-y-1" disabled={pending}>
                <legend className="sr-only">Preset</legend>
                {PRESETS.map(name => (
                  <label
                    key={name}
                    className="flex items-center gap-2 text-sm pointer-coarse:min-h-11"
                  >
                    <input
                      type="radio"
                      name="channel-preset"
                      value={name}
                      checked={mode === name}
                      onChange={() => {
                        setMode(name);
                        // Keep latest shows its real default, not a placeholder.
                        if (name === 'keep_latest' && !rolling)
                          setRolling(String(DEFAULT_KEEP_LATEST));
                      }}
                    />
                    {PRESET_LABELS[name]}
                  </label>
                ))}
              </fieldset>
            </SettingsRow>
            {mode === 'archive_all' && (
              <SettingsRow
                label="Archive all"
                help="Keeps every regular video: no rolling window. Shorts and live streams follow their own settings. Subscription checks keep picking up new uploads, and all existing regular videos are queued once."
              >
                <Button
                  variant="default"
                  disabled={pending}
                  onClick={() =>
                    void guarded(
                      'Archive all videos?',
                      'Turns off the rolling window and queues every regular video of this channel once. Ignored videos stay skipped; downloads start automatically only if Auto download is on.',
                      'Archive all',
                      Archive,
                      () => apply({ preset: 'archive_all' }),
                    )
                  }
                >
                  <Archive aria-hidden="true" />
                  Apply Archive all
                </Button>
              </SettingsRow>
            )}
            {mode !== 'archive_all' && (
              <SettingsRow
                label="Videos to keep"
                htmlFor="channel-rolling-window"
                help={
                  mode === 'custom'
                    ? 'Custom keeps every field exactly as saved. Blank means no rolling window.'
                    : 'Regular videos beyond this number are deleted at the next subscription check.'
                }
                detail={<>Saved policy: {savedRolling || 'Off'}</>}
              >
                <Input
                  id="channel-rolling-window"
                  className="w-20 text-right tabular-nums"
                  inputMode="numeric"
                  value={rolling}
                  disabled={pending}
                  onChange={e => setRolling(e.target.value)}
                />
                <Button
                  variant="destructive"
                  disabled={pending}
                  onClick={async () => {
                    if (pending) return;
                    const value = rolling;
                    // Keep latest never disables: blank means the default. Custom keeps blank
                    // as "no window"; Reset is the explicit way to disable.
                    const draft =
                      value || (mode === 'keep_latest' ? String(DEFAULT_KEEP_LATEST) : '');
                    setConfirming(true);
                    try {
                      if (
                        !draft ||
                        (await confirm({
                          title: 'Save rolling window?',
                          description:
                            'Future subscription checks permanently delete older regular videos of this channel, watched or not. Videos in subscribed playlists are kept.',
                          actionLabel: 'Save rolling window',
                          variant: 'destructive',
                          icon: Save,
                        }))
                      )
                        await saveNumber('rolling_window_size', draft);
                    } finally {
                      setConfirming(false);
                    }
                  }}
                >
                  <Save aria-hidden="true" />
                  Save rolling window
                </Button>
                <Button
                  variant="secondary"
                  disabled={pending}
                  onClick={() => {
                    void saveNumber('rolling_window_size', '');
                  }}
                >
                  <CircleOff aria-hidden="true" />
                  Reset (off)
                </Button>
                <Button
                  variant="secondary"
                  disabled={pending}
                  onClick={() => setRolling(savedRolling)}
                >
                  <X aria-hidden="true" />
                  Cancel
                </Button>
              </SettingsRow>
            )}
            {mode !== 'archive_all' && (
              <p className="px-4 py-2 text-sm text-muted-foreground">
                {resultText(rolling, mode, channelName)}
              </p>
            )}
          </SettingsGroup>
          {mode === 'custom' && (
            <fieldset disabled={pending} className="min-w-0">
              <SettingsGroup
                title="Downloaded from this channel"
                help="Which upload types checks pick up for this channel, and how many of the newest uploads each check looks at. Global follows the global setting, also when that changes."
              >
                <ChannelUploadTypes values={values} save={saved} />
                {values.index_playlists != null && (
                  <SettingsRow
                    label="Playlist indexing override"
                    detail={values.index_playlists ? 'On' : 'Off'}
                  >
                    <Button
                      variant="secondary"
                      disabled={pending}
                      onClick={() => void overwrite('index_playlists', null)}
                    >
                      <Undo2 aria-hidden="true" />
                      Reset playlist indexing override
                    </Button>
                  </SettingsRow>
                )}
              </SettingsGroup>
            </fieldset>
          )}
          {checks}
        </div>
        <div className="min-w-0 space-y-5">
          {mode === 'custom' && (
            <fieldset disabled={pending} className="min-w-0">
              <SettingsGroup
                title="Media"
                help="These replace the global settings for this channel. Use global setting goes back to the global value."
              >
                <FormatSettings
                  idPrefix="channel-"
                  inherit
                  format={values.download_format ?? null}
                  save={value => saved('download_format', value)}
                />
                <SelectSetting
                  id="channel-sponsorblock"
                  label="SponsorBlock"
                  value={override(values.integrate_sponsorblock)}
                  options={OVERRIDE_OPTIONS}
                  onSave={value => saved('integrate_sponsorblock', parseOverride(value))}
                />
              </SettingsGroup>
            </fieldset>
          )}
          {actions}
        </div>
      </div>
      {saveMessage && (
        <p role="status" className="px-1 text-sm text-muted-foreground">
          {saveMessage}
        </p>
      )}
      {validationError && (
        <p role="alert" className="px-1 text-sm">
          {validationError}
        </p>
      )}
      {error && (
        <p role="alert" className="px-1 text-sm">
          {error}
        </p>
      )}
    </div>
  );
}
