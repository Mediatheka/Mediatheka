import { useState } from 'react';
import { TitleFilter } from '../components/TitleFilter';
import { SettingsLoad } from '../components/SettingsRows';
import { settingsError } from '../lib/settings';
import { saveApplicationSetting } from '../lib/settingsApplication';
import { useApplicationSettings } from '../lib/useApplicationSettings';

/** The global title filter, which applies to every channel in addition to its own. */
export default function SettingsFilter() {
  const { settings, error, retry } = useApplicationSettings();
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState('');
  if (!settings) return <SettingsLoad name="settings" error={error} retry={retry} />;
  return (
    <>
      {saveError && <p role="alert">{saveError}</p>}
      <TitleFilter
        stored={settings.downloads.title_filter ?? ''}
        pending={saving}
        save={async pattern => {
          setSaving(true);
          setSaveError('');
          try {
            await saveApplicationSetting('downloads', 'title_filter', pattern);
            return true;
          } catch (caught) {
            setSaveError(settingsError(caught));
            return false;
          } finally {
            setSaving(false);
          }
        }}
        refresh={() => {}}
      />
    </>
  );
}
