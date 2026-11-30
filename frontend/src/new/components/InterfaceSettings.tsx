import { useUserConfigStore } from '../../stores/UserConfigStore';
import { SelectSetting, SettingsGroup, TextSetting } from './SettingsRows';
import { pageSizePayload, saveUserSettings } from '../lib/settingsUser';
import type { Theme } from '../lib/theme';
import { chooseTheme, useThemeStore } from '../lib/themeStore';

/** Personal settings, available to every account. */
export function InterfaceSettings() {
  const { userConfig, setUserConfig } = useUserConfigStore();
  const theme = useThemeStore(state => state.theme);
  return (
    <SettingsGroup title="Interface">
      <SelectSetting
        id="theme"
        label="Theme"
        help="Saved in this browser."
        value={theme}
        options={[
          ['system', 'System'],
          ['light', 'Light'],
          ['dark', 'Dark'],
        ]}
        onSave={async value => chooseTheme(value as Theme)}
      />
      <TextSetting
        id="page-size"
        label="Items per page"
        numeric
        value={String(userConfig.page_size)}
        parse={pageSizePayload}
        onSave={async values => setUserConfig(await saveUserSettings(values))}
      />
    </SettingsGroup>
  );
}
