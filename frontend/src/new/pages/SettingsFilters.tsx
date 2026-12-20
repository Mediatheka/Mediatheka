import { NavLink, useMatch } from 'react-router-dom';
import { ignoredSettingsPath } from '../lib/settingsTopics';
import NewRoutes from '../routes';
import SettingsFilter from './SettingsFilter';
import SettingsIgnored from './SettingsIgnored';

export default function SettingsFilters() {
  const ignored = useMatch(ignoredSettingsPath);
  return (
    <>
      <nav
        aria-label="Filters"
        className="flex gap-4 text-sm font-medium [&_a[aria-current]]:underline underline-offset-4"
      >
        <NavLink end to={NewRoutes.SettingsTopic('filters')}>
          Title Filter
        </NavLink>
        <NavLink to={ignoredSettingsPath}>Ignored Videos</NavLink>
      </nav>
      {ignored ? <SettingsIgnored /> : <SettingsFilter />}
    </>
  );
}
