import { useState } from 'react';
import useIsAdmin from '../../functions/useIsAdmin';
import { useAppSettingsStore } from '../../stores/AppSettingsStore';
import { useUserConfigStore } from '../../stores/UserConfigStore';
import { SelectSetting, SettingsGroup, SwitchSetting, TextSetting } from './SettingsRows';
import { saveApplicationSetting } from '../lib/settingsApplication';
import { pageSizePayload, saveUserSettings } from '../lib/settingsUser';
import type { Theme } from '../lib/theme';
import { chooseTheme, useThemeStore } from '../lib/themeStore';

function InstallationThemeSettings() {
  const theme = useAppSettingsStore(state => state.appSettingsConfig.application.custom_theme);
  const [customDraft, setCustomDraft] = useState(false);
  const custom = customDraft || Boolean(theme);
  return (
    <>
      <SelectSetting
        id="installation-theme-mode"
        label="Theme"
        help="Applies to everyone who uses this installation."
        value={custom ? 'custom' : 'default'}
        options={[
          ['default', 'Default'],
          ['custom', 'Custom'],
        ]}
        onSave={async mode => {
          if (mode === 'custom') {
            setCustomDraft(true);
          } else {
            await saveApplicationSetting('application', 'theme_url', null);
            setCustomDraft(false);
          }
        }}
      />
      {custom && (
        <TextSetting
          id="installation-theme-url"
          label="Theme URL"
          help="Enter a tweakcn theme page URL. Save with Enter or by leaving the field."
          value={theme?.url ?? ''}
          parse={draft => draft.trim()}
          onSave={async url => {
            await saveApplicationSetting('application', 'theme_url', url);
            setCustomDraft(false);
          }}
        />
      )}
    </>
  );
}

export function InterfaceSettings() {
  const { userConfig, setUserConfig } = useUserConfigStore();
  const theme = useThemeStore(state => state.theme);
  const admin = useIsAdmin();
  return (
    <SettingsGroup title="Interface">
      <SelectSetting
        id="theme"
        label="Appearance"
        help="Saved in this browser."
        value={theme}
        options={[
          ['system', 'System'],
          ['light', 'Light'],
          ['dark', 'Dark'],
        ]}
        onSave={async value => chooseTheme(value as Theme)}
      />
      {admin && <InstallationThemeSettings />}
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
