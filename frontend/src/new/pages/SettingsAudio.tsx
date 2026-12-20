import { AudiobookSettings } from '../components/AudiobookSettings';
import { saveApplicationSetting } from '../lib/settingsApplication';
import { useApplicationSettings } from '../lib/useApplicationSettings';
import useIsAdmin from '../../functions/useIsAdmin';
import { TaskScheduleRow } from '../components/ScheduleRow';
import { useSchedules } from '../lib/useSchedules';
import {
  SettingsColumns,
  SettingsGroup,
  SettingsLoad,
  SwitchSetting,
} from '../components/SettingsRows';

import { audioAnchors } from '../lib/settingsTopics';

function Podcasts() {
  const { settings, error, retry } = useApplicationSettings();
  return (
    <SettingsGroup title="Podcasts">
      {/* Until the stored value is known, the switch would show a guess. */}
      {settings ? (
        <SwitchSetting
          id={audioAnchors.podcastDetection}
          label="Podcast Detection"
          help="Use YouTube's podcast label to show podcasts in their own channel tab."
          checked={settings.subscriptions.podcast_detection ?? false}
          onSave={value => saveApplicationSetting('subscriptions', 'podcast_detection', value)}
        />
      ) : (
        <SettingsLoad name="settings" error={error} retry={retry} />
      )}
    </SettingsGroup>
  );
}

function Audiobooks() {
  const schedules = useSchedules();
  return (
    <SettingsGroup title="Audiobooks">
      <AudiobookSettings />
      {schedules.error || !schedules.data ? (
        <SettingsLoad name="schedules" error={schedules.error} retry={schedules.reload} />
      ) : (
        <TaskScheduleRow
          label="Check Audiobook Playlists"
          help="Checks the playlists that audiobooks follow."
          name="check_audiobooks"
          tasks={schedules.data.tasks}
          zone={schedules.data.zone}
          reload={schedules.reload}
        />
      )}
    </SettingsGroup>
  );
}

export default function SettingsAudio() {
  const admin = useIsAdmin();
  return admin ? (
    <SettingsColumns left={<Audiobooks />} right={<Podcasts />} />
  ) : (
    <div className="max-w-2xl">
      <Podcasts />
    </div>
  );
}
