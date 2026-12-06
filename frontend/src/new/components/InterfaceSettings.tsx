import { useUserConfigStore } from '../../stores/UserConfigStore';
import { SelectSetting, SettingsGroup, SwitchSetting, TextSetting } from './SettingsRows';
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
      <SwitchSetting
        id="paging"
        label="Paging"
        help="Off: lists load more items as you scroll. On: lists are split into pages."
        checked={userConfig.paging}
        onSave={async paging => setUserConfig(await saveUserSettings({ paging }))}
      />
      {userConfig.paging && (
        <TextSetting
          id="page-size"
          label="Items per page"
          numeric
          value={String(userConfig.page_size)}
          parse={pageSizePayload}
          onSave={async values => setUserConfig(await saveUserSettings(values))}
        />
      )}
    </SettingsGroup>
  );
}
