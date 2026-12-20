import { FolderSync, Import } from 'lucide-react';
import type { useSchedules } from '../lib/useSchedules';
import { ActionRow } from './ActionRow';
import { TaskScheduleRow } from './ScheduleRow';
import { SettingsGroup, SettingsLoad } from './SettingsRows';

export function LibrarySettings({ schedules }: { schedules: ReturnType<typeof useSchedules> }) {
  return (
    <SettingsGroup title="Library">
      {schedules.error || !schedules.data ? (
        <SettingsLoad name="schedules" error={schedules.error} retry={schedules.reload} />
      ) : (
        <>
          <TaskScheduleRow
            label="Refresh Channels and Playlists"
            help="A refresh interval of 90 days is recommended."
            name="check_reindex"
            tasks={schedules.data.tasks}
            config={{
              key: 'days',
              label: 'Refresh After Days',
              unit: ['day', 'days'],
            }}
            zone={schedules.data.zone}
            reload={schedules.reload}
          />
          <TaskScheduleRow
            label="Check Video Availability"
            help="Checks whether archived videos are still on YouTube. It keeps the archived details and files."
            name="check_video_availability"
            tasks={schedules.data.tasks}
            zone={schedules.data.zone}
            reload={schedules.reload}
          />
          <TaskScheduleRow
            label="Check Thumbnails"
            name="thumbnail_check"
            tasks={schedules.data.tasks}
            zone={schedules.data.zone}
            reload={schedules.reload}
          />
        </>
      )}
      <ActionRow
        label="Manual Video Import"
        help="Imports files from /cache/import, starting with the metadata inside each MP4."
        action="Import"
        icon={Import}
        endpoint="/api/appsettings/manual-import/"
        options
      />
      <ActionRow
        label="Rescan Filesystem"
        help="Indexes the media folder from the files and removes missing entries without watch history."
        action="Rescan"
        icon={FolderSync}
        endpoint="/api/appsettings/rescan-filesystem/"
        options
        danger
      />
    </SettingsGroup>
  );
}
