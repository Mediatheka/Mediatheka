import { useState, type ReactNode } from 'react';
import { saveApplicationSetting } from '../lib/settingsApplication';
import {
  audioQualities,
  codecChoices,
  compileFormat,
  parseFormat,
  videoQualities,
  type FormatPreset,
} from '../lib/downloadFormat';
import { useRowSave, type RowSave } from '../lib/settingsRow';
import { optionalText } from '../lib/settingsValues';
import { NativeSelect } from '../ui/native-select';
import { SettingsRow, TextSetting } from './SettingsRows';

const saveFormat = (format: string | null) => saveApplicationSetting('downloads', 'format', format);

function YtDlpLink({ anchor, children }: { anchor: string; children: string }) {
  return (
    <a
      className="underline"
      target="_blank"
      rel="noopener noreferrer"
      href={`https://github.com/yt-dlp/yt-dlp?tab=readme-ov-file#${anchor}`}
    >
      {children}
    </a>
  );
}

function ChoiceRow({
  id,
  label,
  help,
  row,
  busy,
  value,
  options,
  onChoose,
}: {
  id: string;
  label: string;
  help: ReactNode;
  row: RowSave;
  busy: boolean;
  value: string;
  options: readonly (readonly [string, string])[];
  onChoose: (value: string) => void;
}) {
  return (
    <SettingsRow label={label} htmlFor={id} help={help} states={[row.state]}>
      <NativeSelect
        id={id}
        value={value}
        disabled={busy}
        onChange={event => onChoose(event.target.value)}
      >
        {options.map(([option, text]) => (
          <option key={option} value={option}>
            {text}
          </option>
        ))}
      </NativeSelect>
    </SettingsRow>
  );
}

const BEST: FormatPreset = { video: 'best', audio: 'best', codecs: 'any' };
// A channel stores nothing to follow the global setting, so its own "best" needs a string.
const CHANNEL_BEST = 'bv+ba/b';

/**
 * Dropdowns and the custom field edit the same stored yt-dlp format string. With `inherit`,
 * as on a channel, no stored string means the global setting applies.
 */
export function FormatSettings({
  format,
  formatSort = null,
  save = saveFormat,
  inherit = false,
  idPrefix = '',
}: {
  format: string | null;
  formatSort?: string | null;
  save?: (format: string | null) => Promise<unknown>;
  inherit?: boolean;
  idPrefix?: string;
}) {
  const video = useRowSave('Video quality');
  const audio = useRowSave('Audio quality');
  const codecs = useRowSave('Codecs');
  const inherited = inherit && !format?.trim();
  const stored = inherited
    ? undefined
    : inherit && ['bv+ba/b', 'bv*+ba/b'].includes(format?.trim() ?? '')
      ? BEST
      : parseFormat(format);
  const [editing, setEditing] = useState(false);
  // Kept for this visit, so trying a preset does not lose a handwritten string.
  const [lastCustom, setLastCustom] = useState<string | null>(null);
  const custom = editing || (!stored && !inherited);
  const preset: FormatPreset = stored ?? BEST;
  const compile = (next: FormatPreset) => compileFormat(next) ?? (inherit ? CHANNEL_BEST : null);
  // Every row rewrites the whole string, so only one save may run at a time.
  const busy = [video, audio, codecs].some(row => row.state.phase === 'saving');

  async function choose(row: RowSave, change: Partial<FormatPreset>) {
    if (!stored && !inherited) setLastCustom(format);
    if (await row.run(() => save(compile({ ...preset, ...change })))) setEditing(false);
  }
  function chooseVideo(value: string) {
    if (value === 'inherit') {
      if (!stored && !inherited) setLastCustom(format);
      return void video.run(() => save(null)).then(ok => ok && setEditing(false));
    }
    if (value !== 'custom') return void choose(video, { video: value as FormatPreset['video'] });
    if (lastCustom) return void video.run(() => save(lastCustom));
    video.clear();
    setEditing(true);
  }

  return (
    <>
      <ChoiceRow
        id={`${idPrefix}video-quality`}
        label="Video quality"
        help={
          inherit
            ? 'The highest resolution to download for this channel, also for portrait videos. Applies to new downloads.'
            : 'The highest resolution to download, also for portrait videos. Applies to new downloads. Channels can override this.'
        }
        row={video}
        busy={busy}
        value={custom ? 'custom' : inherited ? 'inherit' : preset.video}
        options={[
          ...(inherit ? ([['inherit', 'Use global setting']] as const) : []),
          ...videoQualities,
          ['custom', 'Custom'],
        ]}
        onChoose={chooseVideo}
      />
      {custom ? (
        <TextSetting
          id={`${idPrefix}format`}
          label="Format"
          help={
            <>
              yt-dlp format selector for video and audio, blank for the default. See{' '}
              <YtDlpLink anchor="format-selection">format selection</YtDlpLink>.
            </>
          }
          value={format ?? ''}
          parse={optionalText}
          placeholder={inherit ? 'Global setting' : 'Default'}
          className="w-96 max-w-full"
          onSave={save}
        />
      ) : inherited ? null : (
        <>
          <ChoiceRow
            id={`${idPrefix}audio-quality`}
            label="Audio quality"
            help="The highest audio bitrate to download."
            row={audio}
            busy={busy}
            value={preset.audio}
            options={audioQualities}
            onChoose={value => void choose(audio, { audio: value as FormatPreset['audio'] })}
          />
          <ChoiceRow
            id={`${idPrefix}codecs`}
            label="Codecs"
            help="H.264 + AAC plays on nearly every device without transcoding. YouTube usually offers it only up to 1080p, so higher resolutions come out at 1080p. Other codecs are used only when a video has neither."
            row={codecs}
            busy={busy}
            value={preset.codecs}
            options={codecChoices}
            onChoose={value => void choose(codecs, { codecs: value as FormatPreset['codecs'] })}
          />
        </>
      )}
      {/* A stored order also affects presets, so it is never hidden while set. */}
      {!inherit && (custom || formatSort) && (
        <TextSetting
          id="format-sort"
          label="Format sort"
          help={
            <>
              Comma-separated yt-dlp sort criteria. See{' '}
              <YtDlpLink anchor="sorting-formats">sorting formats</YtDlpLink>.
            </>
          }
          value={formatSort ?? ''}
          parse={optionalText}
          placeholder="Default"
          onSave={value => saveApplicationSetting('downloads', 'format_sort', value)}
        />
      )}
    </>
  );
}
