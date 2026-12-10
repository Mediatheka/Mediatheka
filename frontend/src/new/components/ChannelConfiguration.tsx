import { ListPlus, Save, Trash2 } from 'lucide-react';
import { useState, type ReactNode } from 'react';
import { useConfirm } from './useConfirm';
import { Button } from '../ui/button';
import { Input } from '../ui/input';
import { ChannelUploadTypes } from './ChannelUploadTypes';
import { FormatSettings } from './FormatSettings';
import { SelectSetting, SettingsGroup } from './SettingsRows';
import { errorMessage } from '../videoMetadata';
import { DEFAULT_KEEP_LATEST } from '../lib/channelPresets';
import type { RetentionPreview, RetentionResult } from '../../api/actions/channelRetention';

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

type KeepMode = 'everything' | 'latest';

const OVERRIDE_OPTIONS = [
  ['', 'Use global setting'],
  ['true', 'On'],
  ['false', 'Off'],
] as const;

const count = (value: number) => new Intl.NumberFormat().format(value);
const videoFiles = (value: number) => `${count(value)} video ${value === 1 ? 'file' : 'files'}`;
const videos = (value: number) => `${count(value)} ${value === 1 ? 'video' : 'videos'}`;
const entries = (value: number) => `${count(value)} ${value === 1 ? 'entry' : 'entries'}`;

/** The confirmation of a window that deletes files, naming entries whose files are already gone too. */
function deletionRequest(files: number, missing: number) {
  const kept = 'Videos in subscribed playlists are kept.';
  const outside = `This will delete ${videoFiles(files)} that ${files === 1 ? 'is' : 'are'} outside the rolling window`;
  const gone = `${entries(missing)} whose ${missing === 1 ? 'file is' : 'files are'} already missing`;
  return {
    description: missing ? `${outside} and remove ${gone}. ${kept}` : `${outside}. ${kept}`,
    actionLabel: `Delete ${videos(files)} and save`,
  };
}

/** What a save reports: files that stayed behind are named, not hidden behind Saved. */
function savedMessage(result: RetentionResult): string {
  if (result.failed > 0)
    return `${count(result.failed)} ${result.failed === 1 ? 'file' : 'files'} could not be deleted; the filesystem rescan lists them.`;
  return result.deleted > 0 ? `Saved. Deleted ${videoFiles(result.deleted)}.` : 'Saved';
}

// Values are the channel's overrides; blank ones fall back to the application settings.
export function ChannelConfiguration({
  values,
  pending: operationPending,
  error,
  overwrite,
  previewRetention,
  saveRetention,
  checks,
  actions,
}: {
  values: ConfigValues;
  pending: boolean;
  error: string;
  overwrite: (field: string, value: ConfigValue) => Promise<boolean>;
  /** What saving a choice would do (null keeps everything); throws with the server's message. */
  previewRetention: (keepLatest: number | null) => Promise<RetentionPreview>;
  /** Saves the choice with the preview's confirmation; null when it failed. */
  saveRetention: (
    keepLatest: number | null,
    confirmation: string | null,
  ) => Promise<RetentionResult | null>;
  /** The channel's check schedule, shown after what is kept. */
  checks?: ReactNode;
  /** Maintenance actions, shown last. */
  actions?: ReactNode;
}) {
  const saved = values.rolling_window_size ?? null;
  const { confirm, dialog } = useConfirm();
  const [working, setWorking] = useState('');
  const pending = operationPending || Boolean(working);
  const [mode, setMode] = useState<KeepMode>(saved === null ? 'everything' : 'latest');
  const [draft, setDraft] = useState(String(saved ?? DEFAULT_KEEP_LATEST));
  const [saveMessage, setSaveMessage] = useState('');
  const [validationError, setValidationError] = useState('');

  // Download settings save on their own; the page-level alert carries the server's message.
  const savedOverride = async (field: string, value: ConfigValue) => {
    if (!(await overwrite(field, value))) throw new Error('Could not save.');
  };
  const override = (value: boolean | null | undefined) => (value == null ? '' : String(value));
  const parseOverride = (value: string) => (value === '' ? null : value === 'true');

  const changed = mode === 'everything' ? saved !== null : draft.trim() !== String(saved ?? '');

  const save = async () => {
    if (pending || !changed) return;
    setValidationError('');
    setSaveMessage('');
    let keepLatest: number | null = null;
    if (mode === 'latest') {
      const value = draft.trim();
      keepLatest = Number(value);
      if (!/^[1-9]\d*$/.test(value) || keepLatest > 2147483647) {
        setValidationError('Enter a whole number of videos to keep, from 1 to 2147483647.');
        return;
      }
    }
    setWorking('Counting videos…');
    try {
      const preview = await previewRetention(keepLatest);
      if (keepLatest === null) {
        const queued = preview.queue_count ?? 0;
        if (
          !(await confirm({
            title: 'Keep everything?',
            description: `This queues ${count(queued)} missing ${queued === 1 ? 'video' : 'videos'} for download.`,
            actionLabel: 'Queue and save',
            variant: 'default',
            icon: ListPlus,
          }))
        )
          return;
      } else if (preview.delete_count > 0) {
        // A modal only when files are deleted; entries whose files are already gone save directly,
        // still bound to the preview's confirmation.
        if (
          !(await confirm({
            title: 'Delete videos outside the window?',
            ...deletionRequest(preview.delete_count, preview.missing_count),
            variant: 'destructive',
            icon: Trash2,
          }))
        )
          return;
      }
      setWorking('Saving…');
      const result = await saveRetention(keepLatest, preview.confirmation);
      if (result) {
        setDraft(String(keepLatest ?? DEFAULT_KEEP_LATEST));
        setSaveMessage(savedMessage(result));
      }
    } catch (caught) {
      setValidationError(errorMessage(caught, 'Could not count the videos.'));
    } finally {
      setWorking('');
    }
  };

  return (
    <div className="space-y-5">
      {dialog}
      {/* The order of the global settings: what is kept, when it is checked, how it is
          downloaded, then maintenance. SettingsColumns takes props, and the handler test only
          walks children. */}
      <div className="grid items-start gap-5 lg:grid-cols-2">
        <div className="min-w-0 space-y-5">
          <SettingsGroup
            title="Keep videos"
            help="Which regular videos of this channel stay in the archive. Shorts and live streams follow their own settings."
          >
            <fieldset className="space-y-2 px-4 py-3" disabled={pending}>
              <legend className="sr-only">Keep videos</legend>
              <label className="flex items-center gap-2 text-sm pointer-coarse:min-h-11">
                <input
                  type="radio"
                  name="channel-keep"
                  value="everything"
                  checked={mode === 'everything'}
                  onChange={() => setMode('everything')}
                />
                Keep everything
              </label>
              <div className="flex flex-wrap items-center gap-2 text-sm pointer-coarse:min-h-11">
                <input
                  id="channel-keep-latest"
                  type="radio"
                  name="channel-keep"
                  value="latest"
                  checked={mode === 'latest'}
                  onChange={() => setMode('latest')}
                />
                <label htmlFor="channel-keep-latest">Keep the latest</label>
                <Input
                  aria-label="Number of regular videos to keep"
                  className="w-20 text-right tabular-nums"
                  inputMode="numeric"
                  value={draft}
                  onChange={event => {
                    setMode('latest');
                    setDraft(event.target.value);
                  }}
                />
                <span>regular videos</span>
              </div>
            </fieldset>
            <div className="flex flex-wrap items-center gap-3 px-4 pb-3">
              <Button variant="default" disabled={pending || !changed} onClick={() => void save()}>
                <Save aria-hidden="true" />
                Save
              </Button>
              {working && (
                <span role="status" className="text-sm text-muted-foreground">
                  {working}
                </span>
              )}
            </div>
          </SettingsGroup>
          {checks}
        </div>
        <div className="min-w-0 space-y-5">
          <fieldset disabled={pending} className="min-w-0">
            <SettingsGroup
              title="Download settings for this channel"
              help="These replace the global settings for this channel. Use global setting follows the global value, also when that changes."
            >
              <ChannelUploadTypes values={values} save={savedOverride} />
              <SelectSetting
                id="channel-index-playlists"
                label="Playlist indexing"
                value={override(values.index_playlists)}
                options={OVERRIDE_OPTIONS}
                onSave={value => savedOverride('index_playlists', parseOverride(value))}
              />
              <FormatSettings
                idPrefix="channel-"
                inherit
                format={values.download_format ?? null}
                save={value => savedOverride('download_format', value)}
              />
              <SelectSetting
                id="channel-sponsorblock"
                label="SponsorBlock"
                value={override(values.integrate_sponsorblock)}
                options={OVERRIDE_OPTIONS}
                onSave={value => savedOverride('integrate_sponsorblock', parseOverride(value))}
              />
            </SettingsGroup>
          </fieldset>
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
