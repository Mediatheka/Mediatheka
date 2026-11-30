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
            label="Refresh metadata"
            name="check_reindex"
            tasks={schedules.data.tasks}
            config={{
              key: 'days',
              label: 'Refresh after days (90 recommended)',
              summary: days => `older than ${days} days`,
            }}
            zone={schedules.data.zone}
            reload={schedules.reload}
          />
          <TaskScheduleRow
            label="Artwork repair"
            name="thumbnail_check"
            tasks={schedules.data.tasks}
            zone={schedules.data.zone}
            reload={schedules.reload}
          />
        </>
      )}
      <ActionRow
        label="Manual import"
        help="Imports files from cache/import. Use the options only when they fit your files."
        action="Import"
        endpoint="/api/appsettings/manual-import/"
        options
      />
      <ActionRow
        label="Embed metadata"
        help="Writes archive metadata as MP4 tags. This modifies existing media files."
        action="Embed"
        endpoint="/api/task/by-name/resync_metadata/"
        danger
      />
      <ActionRow
        label="Rescan filesystem"
        help="Scans the media folder and removes the metadata of files that are missing."
        action="Rescan"
        endpoint="/api/appsettings/rescan-filesystem/"
        options
        danger
      />
    </SettingsGroup>
  );
}
