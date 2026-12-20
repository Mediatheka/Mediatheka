import { optionalText } from '../lib/settingsValues';
import type { AppSettingsConfigType } from '../../api/loader/loadAppsettingsConfig';
import { saveApplicationSetting } from '../lib/settingsApplication';
import { useApplicationSettings } from '../lib/useApplicationSettings';
import { FormatSettings } from '../components/FormatSettings';
import { SubscriptionSettings } from '../components/SubscriptionSettings';
import {
  SelectSetting,
  SettingsColumns,
  SettingsGroup,
  SettingsLoad,
  SwitchSetting,
  TextSetting,
} from '../components/SettingsRows';

type Downloads = AppSettingsConfigType['downloads'];
const save = (key: keyof Downloads) => (value: string | number | boolean | null) =>
  saveApplicationSetting('downloads', key, value);

function Media({ downloads }: { downloads: Downloads }) {
  return (
    <SettingsGroup title="Media">
      <FormatSettings format={downloads.format} formatSort={downloads.format_sort} />
      <SwitchSetting
        id="sponsorblock"
        label="SponsorBlock"
        help="Channels can override this."
        checked={downloads.integrate_sponsorblock}
        onSave={save('integrate_sponsorblock')}
      />
    </SettingsGroup>
  );
}

function Subtitles({ downloads }: { downloads: Downloads }) {
  return (
    <SettingsGroup title="Subtitles">
      <TextSetting
        id="subtitle"
        label="Languages"
        help="Comma-separated language codes, for example en, de, zh-Hans. Blank downloads none."
        value={downloads.subtitle ?? ''}
        parse={optionalText}
        placeholder="None"
        onSave={save('subtitle')}
      />
      <SelectSetting
        id="subtitle-source"
        label="Source"
        value={downloads.subtitle_source || 'user'}
        options={[
          ['user', 'Uploaded'],
          ['auto', 'Auto-Generated Fallback'],
        ]}
        onSave={save('subtitle_source')}
      />
      <SwitchSetting
        id="subtitle-index"
        label="Index Subtitles"
        help="Makes subtitle text searchable."
        checked={downloads.subtitle_index}
        onSave={save('subtitle_index')}
      />
    </SettingsGroup>
  );
}

export default function SettingsVideo() {
  const { settings, error, retry } = useApplicationSettings();
  if (!settings) return <SettingsLoad name="settings" error={error} retry={retry} />;
  return (
    <SettingsColumns
      left={
        <>
          <Media downloads={settings.downloads} />
          <Subtitles downloads={settings.downloads} />
        </>
      }
      right={<SubscriptionSettings subscriptions={settings.subscriptions} />}
    />
  );
}
