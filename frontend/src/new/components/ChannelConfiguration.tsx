import { ListPlus, Save, Trash2 } from 'lucide-react';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { useConfirm } from './useConfirm';
import { Button } from '../ui/button';
import { Input } from '../ui/input';
import { ChannelUploadTypes } from './ChannelUploadTypes';
import { FormatSettings } from './FormatSettings';
import { SelectSetting, SettingsGroup, SwitchSetting } from './SettingsRows';
import { errorMessage } from '../videoMetadata';
import { DEFAULT_KEEP_LATEST } from '../lib/channelPresets';
import { useApplicationSettings } from '../lib/useApplicationSettings';
import type {
  RetentionPreview,
  RetentionResult,
  RetentionType,
} from '../../api/actions/channelRetention';
import { countOf, plural } from '../lib/plural';
import { subscribedVariants, variantLabel, type ChannelProfile } from '../lib/sources';
import { FilterSwitches } from './FilterSwitches';

export type ConfigValue = string | boolean | number | string[] | null;
export type ConfigValues = {
  rolling_window_size?: number | null;
  rolling_window_shorts_size?: number | null;
  download_format?: string | null;
  integrate_sponsorblock?: boolean | null;
  index_playlists?: boolean | null;
  auto_ignore_filter?: string | null;
  subscriptions_channel_size?: number | null;
  subscriptions_shorts_channel_size?: number | null;
  subscriptions_live_channel_size?: number | null;
  subscriptions_variants?: string[] | null;
  download_audio_description?: boolean | null;
};

type KeepMode = 'everything' | 'latest';

const OVERRIDE_OPTIONS = [
  ['', 'Use Global Setting'],
  ['true', 'On'],
  ['false', 'Off'],
] as const;

const mediaFiles = (value: number, shorts: boolean) =>
  shorts ? countOf(value, 'Short', 'Shorts') : countOf(value, 'video file', 'video files');
const uploads = (value: number, shorts: boolean) =>
  shorts ? countOf(value, 'Short', 'Shorts') : countOf(value, 'video', 'videos');
const videos = (value: number) => countOf(value, 'Video', 'Videos');
const entries = (value: number) => countOf(value, 'entry', 'entries');

/** The confirmation of a window that deletes files, naming entries whose files are already gone too. */
function deletionRequest(
  { delete_count: files, missing_count: missing, queued_count: queued }: RetentionPreview,
  shorts: boolean,
) {
  const kept = `${shorts ? 'Shorts' : 'Videos'} in subscribed and custom playlists are kept.`;
  const outside = `This will delete ${mediaFiles(files, shorts)} that ${plural(files, 'is', 'are')} outside the rolling window`;
  const gone = `${entries(missing)} whose ${plural(missing, 'file is', 'files are')} already missing`;
  const queue =
    queued > 0 ? ` This will also remove ${uploads(queued, shorts)} from the queue.` : '';
  return {
    description: `${outside}${missing ? ` and remove ${gone}` : ''}.${queue} ${kept}`,
    actionLabel: `Delete ${shorts ? uploads(files, shorts) : videos(files)} and Save`,
  };
}

/** What a save reports: files that stayed behind are named, not hidden behind Saved. */
function savedMessage(result: RetentionResult, shorts: boolean): string {
  const queue =
    result.dequeued > 0 ? ` Removed ${uploads(result.dequeued, shorts)} from the queue.` : '';
  if (result.failed > 0)
    return `${countOf(result.failed, 'file', 'files')} could not be deleted; the filesystem rescan lists them.${queue}`;
  const deleted = result.deleted > 0 ? ` Deleted ${mediaFiles(result.deleted, shorts)}.` : '';
  return deleted || queue ? `Saved.${deleted}${queue}` : 'Saved';
}

type RetentionActions = {
  /** What saving a choice would do (null keeps everything); throws with the server's message. */
  previewRetention: (keepLatest: number | null, type: RetentionType) => Promise<RetentionPreview>;
  /** Saves the choice with its own preview's confirmation. */
  saveRetention: (
    keepLatest: number | null,
    confirmation: string | null,
    type: RetentionType,
  ) => Promise<RetentionResult>;
};

function KeepWindow({
  type,
  saved,
  keep,
  busy,
  setBusy,
  off,
  loading,
  settingsError,
  previewRetention,
  saveRetention,
}: RetentionActions & {
  type: RetentionType;
  saved: number | null;
  keep?: ChannelProfile['source']['keep'];
  busy: boolean;
  setBusy: (busy: boolean) => void;
  off?: boolean;
  loading?: boolean;
  settingsError?: boolean;
}) {
  const shorts = type === 'shorts';
  const name = `channel-keep-${type}`;
  const keepTitle = shorts ? 'Keep Shorts' : (keep?.title ?? 'Keep Videos');
  const disabled = Boolean(off || loading);
  const { confirm, dialog } = useConfirm();
  const [working, setWorking] = useState('');
  const [mode, setMode] = useState<KeepMode>(saved === null ? 'everything' : 'latest');
  const [draft, setDraft] = useState(String(saved ?? DEFAULT_KEEP_LATEST));
  const [saveMessage, setSaveMessage] = useState('');
  const [validationError, setValidationError] = useState('');
  const changed = mode === 'everything' ? saved !== null : draft.trim() !== String(saved ?? '');

  const canSave = !busy && changed && (mode === 'everything' || !disabled);
  const save = async () => {
    if (!canSave) return;
    setValidationError('');
    setSaveMessage('');
    let keepLatest: number | null = null;
    if (mode === 'latest') {
      const value = draft.trim();
      keepLatest = Number(value);
      if (!/^[1-9]\d*$/.test(value) || keepLatest > 2147483647) {
        setValidationError(
          `Enter a whole number of ${shorts ? 'Shorts' : 'videos'} to keep, from 1 to 2.147.483.647.`,
        );
        return;
      }
    }
    setBusy(true);
    setWorking(shorts ? 'Counting Shorts…' : 'Counting videos…');
    try {
      const preview = await previewRetention(keepLatest, type);
      if (keepLatest === null && !shorts) {
        const queued = preview.queue_count ?? 0;
        if (
          !(await confirm({
            title: 'Keep Everything?',
            description: `This queues ${countOf(queued, 'missing video', 'missing videos')} for download.`,
            actionLabel: 'Queue and Save',
            variant: 'default',
            icon: ListPlus,
          }))
        )
          return;
      } else if (keepLatest !== null && preview.delete_count > 0) {
        // A modal only when files are deleted; entries whose files are already gone save directly,
        // still bound to the preview's confirmation.
        if (
          !(await confirm({
            title: shorts
              ? 'Delete Shorts Outside the Window?'
              : 'Delete Videos Outside the Window?',
            ...deletionRequest(preview, shorts),
            variant: 'destructive',
            icon: Trash2,
          }))
        )
          return;
      }
      setWorking('Saving…');
      const result = await saveRetention(keepLatest, preview.confirmation, type);
      setDraft(String(keepLatest ?? DEFAULT_KEEP_LATEST));
      setSaveMessage(savedMessage(result, shorts));
    } catch (caught) {
      setValidationError(
        errorMessage(
          caught,
          shorts ? 'Could not save the Shorts setting.' : 'Could not save the video setting.',
        ),
      );
    } finally {
      setWorking('');
      setBusy(false);
    }
  };

  return (
    <>
      {dialog}
      <SettingsGroup
        title={keepTitle}
        help={
          shorts
            ? 'Keep the newest Shorts from the Shorts tab or keep all downloaded Shorts.'
            : (keep?.help ??
              'Choose which regular videos stay in the archive. This setting leaves Shorts and live streams alone.')
        }
      >
        <fieldset className="space-y-2 px-4 py-3" disabled={busy}>
          <legend className="sr-only">{keepTitle}</legend>
          <label className="flex items-center gap-2 text-sm">
            <input
              type="radio"
              name={name}
              value="everything"
              checked={mode === 'everything'}
              onChange={() => setMode('everything')}
            />
            {shorts ? 'Keep All Downloaded Shorts' : 'Keep Everything'}
          </label>
          <div className="flex flex-wrap items-center gap-2 text-sm">
            <input
              id={`${name}-latest`}
              type="radio"
              name={name}
              value="latest"
              disabled={disabled}
              checked={mode === 'latest'}
              onChange={() => setMode('latest')}
            />
            <label htmlFor={`${name}-latest`}>Keep the latest</label>
            <Input
              aria-label={`Number of ${shorts ? 'Shorts' : keep ? 'Episodes' : 'Regular Videos'} to Keep`}
              className="w-20 text-right tabular-nums"
              inputMode="numeric"
              disabled={disabled}
              value={draft}
              onChange={event => {
                setMode('latest');
                setDraft(event.target.value);
              }}
            />
            <span>{shorts ? 'Shorts' : (keep?.unit ?? 'regular videos')}</span>
          </div>
        </fieldset>
        {off && (
          <p className="px-4 py-3 text-sm text-muted-foreground">
            Shorts are off for this channel. Turn on Shorts in Download Settings for This Channel.
          </p>
        )}
        {settingsError && (
          <p role="alert" className="px-4 py-3 text-sm">
            Could not load the global Shorts setting.
          </p>
        )}
        <div className="flex flex-wrap items-center gap-3 px-4 py-3">
          <Button
            variant="default"
            aria-label={`Save ${keepTitle}`}
            disabled={!canSave}
            onClick={() => void save()}
          >
            <Save aria-hidden="true" />
            Save
          </Button>
          {working && (
            <span role="status" className="text-sm text-muted-foreground">
              {working}
            </span>
          )}
        </div>
        {saveMessage && (
          <p role="status" className="px-4 py-3 text-sm text-muted-foreground">
            {saveMessage}
          </p>
        )}
        {validationError && (
          <p role="alert" className="px-4 py-3 text-sm">
            {validationError}
          </p>
        )}
      </SettingsGroup>
    </>
  );
}

// Values are the channel's overrides; blank ones fall back to the application settings.
export function ChannelConfiguration({
  profile,
  values,
  pending,
  error,
  overwrite,
  previewRetention,
  saveRetention,
  checks,
  actions,
  reload,
}: {
  /** What the channel is at its source and so which settings apply; a YouTube channel's without it. */
  profile?: ChannelProfile;
  /** How the page's reloads of the channel went, so that a saved choice knows when the page caught up. */
  reload?: ChannelReload;
  values: ConfigValues;
  pending: boolean;
  error: string;
  overwrite: (field: string, value: ConfigValue) => Promise<boolean>;
  /** The channel's check schedule, shown after what is kept. */
  checks?: ReactNode;
  /** Maintenance actions, shown last. */
  actions?: ReactNode;
} & RetentionActions) {
  const { settings, error: loadError } = useApplicationSettings();
  const shortsSize =
    values.subscriptions_shorts_channel_size ?? settings?.subscriptions.shorts_channel_size;
  const [busy, setBusy] = useState(false);
  const retention = { previewRetention, saveRetention, busy: pending || busy, setBusy };
  const source = profile?.source;
  const noun = profile?.noun ?? 'channel';
  const subscribable = profile?.subscribable !== false;
  const variants = source?.variants ?? [];

  // Download settings save on their own; the page-level alert carries the server's message.
  const savedOverride = async (field: string, value: ConfigValue) => {
    if (!(await overwrite(field, value))) throw new Error('Could not save.');
  };
  const override = (value: boolean | null | undefined) => (value == null ? '' : String(value));
  const parseOverride = (value: string) => (value === '' ? null : value === 'true');

  return (
    <div className="space-y-5">
      {/* The order of the global settings: what is kept, when it is checked, how it is
          downloaded, then maintenance. SettingsColumns takes props, and the handler test only
          walks children. */}
      <div className="grid items-start gap-5 lg:grid-cols-2">
        <div className="min-w-0 space-y-5">
          {/* A channel that cannot be subscribed is never checked, so nothing is kept or downloaded by rule. */}
          {subscribable && (
            <KeepWindow
              {...retention}
              type="videos"
              saved={values.rolling_window_size ?? null}
              keep={source?.keep}
            />
          )}
          {subscribable && (!source || source.uploadTypes.includes('shorts')) && (
            <KeepWindow
              {...retention}
              type="shorts"
              saved={values.rolling_window_shorts_size ?? null}
              off={shortsSize === 0}
              loading={shortsSize === undefined}
              settingsError={shortsSize === undefined && Boolean(loadError)}
            />
          )}
          {checks}
        </div>
        <div className="min-w-0 space-y-5">
          {subscribable && (
            <fieldset disabled={pending} className="min-w-0">
              <SettingsGroup
                title={
                  noun === 'show'
                    ? 'Download Settings for This Show'
                    : 'Download Settings for This Channel'
                }
                help={`These replace the global settings for this ${noun}. Use Global Setting follows the global value, also when that changes.`}
              >
                <ChannelUploadTypes
                  values={values}
                  types={source?.uploadTypes}
                  settings={settings}
                  save={savedOverride}
                />
                {variants.length > 0 && (
                  <SubscriptionVariants
                    variants={variants}
                    chosen={values.subscriptions_variants}
                    reload={reload}
                    save={value => savedOverride('subscriptions_variants', value)}
                  />
                )}
                {/* Off is no override, as for a show that never had the switch. */}
                {source?.audioDescription && (
                  <SwitchSetting
                    id="channel-audio-description"
                    label="Audio Description"
                    help="Downloads take the described sound where an episode offers it, otherwise the normal sound. It applies to future downloads; archived episodes stay as they are."
                    checked={values.download_audio_description === true}
                    onSave={value => savedOverride('download_audio_description', value || null)}
                  />
                )}
                {source?.playlistIndexing !== false && (
                  <SelectSetting
                    id="channel-index-playlists"
                    label="Playlist Indexing"
                    value={override(values.index_playlists)}
                    options={OVERRIDE_OPTIONS}
                    onSave={value => savedOverride('index_playlists', parseOverride(value))}
                  />
                )}
                <FormatSettings
                  idPrefix="channel-"
                  inherit
                  format={values.download_format ?? null}
                  save={value => savedOverride('download_format', value)}
                />
                {source?.sponsorBlock !== false && (
                  <SelectSetting
                    id="channel-sponsorblock"
                    label="SponsorBlock"
                    value={override(values.integrate_sponsorblock)}
                    options={OVERRIDE_OPTIONS}
                    onSave={value => savedOverride('integrate_sponsorblock', parseOverride(value))}
                  />
                )}
              </SettingsGroup>
            </fieldset>
          )}
          {actions}
        </div>
      </div>
      {error && (
        <p role="alert" className="px-1 text-sm">
          {error}
        </p>
      )}
    </div>
  );
}

/**
 * Which variants of a show its subscription takes, the standard episodes preselected. The source's first variant
 * stands for no override, so choosing only it clears the override; at least one variant stays chosen.
 */
/** How the page's reloads of the channel went: how many have settled, and whether the last one failed. */
export type ChannelReload = { settled: number; failed: boolean };

function SubscriptionVariants({
  variants,
  chosen,
  reload,
  save,
}: {
  variants: readonly string[];
  chosen?: string[] | null;
  reload?: ChannelReload;
  save: (value: string[] | null) => Promise<void>;
}) {
  const [message, setMessage] = useState('');
  // The last choice sent, and once its save went through, how many reloads had settled by then. It stays on
  // screen, and the switches wait, until the reload after the save settles, so a further switch builds on it
  // rather than on the overrides from before the save.
  const [sent, setSent] = useState<{ value: string[]; after: number | null } | null>(null);
  // How many reloads have settled, for the save that resolves later to read.
  const settled = useRef(reload?.settled ?? 0);
  useEffect(() => {
    settled.current = reload?.settled ?? 0;
  });
  const stored = subscribedVariants(variants, chosen);
  const same =
    sent !== null &&
    sent.value.length === stored.length &&
    sent.value.every(variant => stored.includes(variant));
  const done = sent?.after != null && reload !== undefined && reload.settled > sent.after;
  // A reload that worked hands the switches back to the channel; after a failed one they show what was saved,
  // which the server holds, until a reload works. Without reload reports the channel carrying it ends the wait.
  const clear = sent !== null && (reload ? done && !reload.failed : same);
  if (clear) setSent(null);
  const choice = clear ? null : sent;
  const waiting = choice !== null && !done && !(reload === undefined && same);
  const selected = choice ? choice.value : stored;
  return (
    <div className="space-y-1 px-4 py-3">
      <FilterSwitches
        label="Subscription Takes"
        options={variants}
        labels={Object.fromEntries(variants.map(variant => [variant, variantLabel(variant)]))}
        selected={selected}
        disabled={waiting}
        onChange={next => {
          if (!next.length) {
            setMessage('Choose at least one variant.');
            return;
          }
          setMessage('');
          setSent({ value: next, after: null });
          const standard = next.length === 1 && next[0] === variants[0];
          void save(standard ? null : next).then(
            () =>
              setSent(current =>
                current?.value === next ? { value: next, after: settled.current } : current,
              ),
            caught => {
              setSent(current => (current?.value === next ? null : current));
              setMessage(errorMessage(caught, 'Could not save.'));
            },
          );
        }}
      />
      <p className="text-xs text-muted-foreground">
        Audio description, original version and sign language are episodes of their own. A check
        queues the variants switched on here.
      </p>
      {message && (
        <p role="alert" className="text-sm">
          {message}
        </p>
      )}
    </div>
  );
}
