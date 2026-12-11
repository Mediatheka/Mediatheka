import { X } from 'lucide-react';
import { Navigate, useLocation, useParams } from 'react-router-dom';
import useCanManageApp from '../../functions/useCanManageApp';
import {
  defaultSettingsPath,
  legacySettingsPath,
  settingsTopics,
  type SettingsTopic,
} from '../lib/settingsTopics';
import { useSettingsNotice } from '../lib/settingsRow';
import { Button } from '../ui/button';
import SettingsDownloads from './SettingsDownloads';
import SettingsFilter from './SettingsFilter';
import SettingsIgnored from './SettingsIgnored';
import SettingsSystem from './SettingsSystem';
import SettingsInfo from './SettingsInfo';

const pages: Record<SettingsTopic, () => React.ReactNode> = {
  downloads: SettingsDownloads,
  filter: SettingsFilter,
  ignored: SettingsIgnored,
  system: SettingsSystem,
  info: SettingsInfo,
};

export default function Settings() {
  const canManageApp = useCanManageApp();
  const { topic = '' } = useParams();
  const { hash } = useLocation();
  const notice = useSettingsNotice(state => state.message);
  const legacy = topic ? undefined : legacySettingsPath(hash.slice(1));
  if (legacy) return <Navigate to={legacy} replace />;
  const current = settingsTopics.find(item => item.slug === topic);
  if (!current || (current.manage && !canManageApp))
    return <Navigate to={defaultSettingsPath(Boolean(canManageApp))} replace />;
  const Page = pages[current.slug];
  return (
    <section className="space-y-4">
      <title>{`YouTube Archivar | Settings: ${current.label}`}</title>
      <h1 className="sr-only">Settings: {current.label}</h1>
      {notice && (
        <div role="alert" className="flex flex-wrap items-center gap-3 text-sm">
          <span>{notice}</span>
          <Button variant="secondary" onClick={() => useSettingsNotice.setState({ message: '' })}>
            <X aria-hidden="true" />
            Dismiss
          </Button>
        </div>
      )}
      <Page key={current.slug} />
    </section>
  );
}
