import { X } from 'lucide-react';
import { Navigate, useLocation, useMatch, useParams } from 'react-router-dom';
import useCanManageApp from '../../functions/useCanManageApp';
import {
  audioAnchors,
  defaultSettingsPath,
  ignoredSettingsPath,
  legacySettingsPath,
  settingsTopics,
  type SettingsTopic,
} from '../lib/settingsTopics';
import { useSettingsNotice } from '../lib/settingsRow';
import { Button } from '../ui/button';
import SettingsGeneral from './SettingsGeneral';
import SettingsAudio from './SettingsAudio';
import SettingsVideo from './SettingsVideo';
import SettingsSources from './SettingsSources';
import SettingsFilters from './SettingsFilters';
import SettingsSystem from './SettingsSystem';
import { scheduleTopic } from '../lib/taskRuns';
import NewRoutes from '../routes';

const generalAnchors = new Set([
  'interface',
  'theme',
  'installation-theme-mode',
  'installation-theme-url',
  'paging',
  'page-size',
  'playback',
  'autoplay',
  'theater-mode',
  'playback-speed',
]);

const audioIds = new Set(Object.values(audioAnchors));

const pages: Record<SettingsTopic, () => React.ReactNode> = {
  general: SettingsGeneral,
  video: SettingsVideo,
  audio: SettingsAudio,
  sources: SettingsSources,
  filters: SettingsFilters,
  system: SettingsSystem,
};

export default function Settings({ dashboard = false }: { dashboard?: boolean }) {
  const canManageApp = useCanManageApp();
  const ignored = useMatch(ignoredSettingsPath);
  const { topic = ignored ? 'filters' : '' } = useParams();
  const { hash, search } = useLocation();
  const notice = useSettingsNotice(state => state.message);
  if (dashboard || topic === 'info') {
    const pathname = canManageApp ? NewRoutes.SettingsTopic('system') : defaultSettingsPath();
    return <Navigate to={{ pathname, search, hash: '#system-information' }} replace />;
  }
  if (topic === 'system') {
    const id = hash.slice(1);
    if (generalAnchors.has(id) || (!canManageApp && id === 'system-information'))
      return <Navigate to={{ pathname: defaultSettingsPath(), search, hash }} replace />;
    if (audioIds.has(id))
      return <Navigate to={{ pathname: NewRoutes.SettingsTopic('audio'), search, hash }} replace />;
  }
  if ((topic === 'downloads' || topic === 'system') && hash.startsWith('#schedule-')) {
    const target =
      topic === 'downloads' ? 'sources' : scheduleTopic(hash.slice('#schedule-'.length));
    if (target && target !== topic)
      return <Navigate to={{ pathname: NewRoutes.SettingsTopic(target), search, hash }} replace />;
  }
  const legacy = legacySettingsPath(topic || hash.slice(1));
  if (legacy)
    return <Navigate to={{ pathname: legacy, search, hash: topic ? hash : '' }} replace />;
  const current = settingsTopics.find(item => item.slug === topic);
  if (!current || (current.manage && !canManageApp))
    return <Navigate to={{ pathname: defaultSettingsPath(), search }} replace />;
  const label = ignored
    ? 'Ignored Videos'
    : current.slug === 'filters'
      ? 'Title Filter'
      : current.label;
  const Page = pages[current.slug];
  return (
    <section className="space-y-4">
      <title>{`Mediatheka | Settings: ${label}`}</title>
      <h1 className="sr-only">Settings: {label}</h1>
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
