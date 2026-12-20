import useIsAdmin from '../../functions/useIsAdmin';
import type { AppSettingsConfigType } from '../../api/loader/loadAppsettingsConfig';
import { saveApplicationSetting } from '../lib/settingsApplication';
import {
  megabytesText,
  optionalMegabytes,
  optionalText,
  optionalWhole,
} from '../lib/settingsValues';
import { useApplicationSettings } from '../lib/useApplicationSettings';
import { useSchedules } from '../lib/useSchedules';
import { scheduleAnchor } from '../lib/settingsSchedule';
import { CookieSetting } from '../components/CookieSetting';
import { ScheduleRow, TaskScheduleRow } from '../components/ScheduleRow';
import {
  SettingsColumns,
  SettingsGroup,
  SettingsLoad,
  SwitchSetting,
  TextSetting,
} from '../components/SettingsRows';

type Downloads = AppSettingsConfigType['downloads'];
const save = (key: keyof Downloads) => (value: string | number | boolean | null) =>
  saveApplicationSetting('downloads', key, value);

function Limits({ downloads }: { downloads: Downloads }) {
  return (
    <SettingsGroup title="Limits">
      <TextSetting
        id="limit-speed"
        label="Download Speed"
        help="0 or blank for no limit."
        unit="MB/s"
        numeric
        value={megabytesText(downloads.limit_speed)}
        parse={optionalMegabytes}
        placeholder="None"
        onSave={save('limit_speed')}
      />
      <TextSetting
        id="throttled-rate"
        label="Restart When Slower Than"
        help="Restarts a download that YouTube throttles below this rate. 0 or blank to ignore."
        unit="kB/s"
        numeric
        value={String(downloads.throttledratelimit ?? '')}
        parse={optionalWhole}
        placeholder="None"
        onSave={save('throttledratelimit')}
      />
      <TextSetting
        id="sleep-interval"
        label="Pause between Requests"
        help="Randomized by ±50%. At least 10 seconds is recommended."
        unit="s"
        numeric
        value={String(downloads.sleep_interval ?? '')}
        parse={optionalWhole}
        onSave={save('sleep_interval')}
      />
    </SettingsGroup>
  );
}

export default function SettingsSources() {
  const admin = useIsAdmin();
  const { settings, error, retry } = useApplicationSettings();
  const schedules = useSchedules();
  const downloads = settings?.downloads;
  return (
    <SettingsColumns
      left={
        <>
          {!downloads && <SettingsLoad name="settings" error={error} retry={retry} />}
          <SettingsGroup title="Checks and Downloads">
            {schedules.error || !schedules.data ? (
              <SettingsLoad name="schedules" error={schedules.error} retry={schedules.reload} />
            ) : (
              <>
                <ScheduleRow
                  id={scheduleAnchor('channel_checks')}
                  label="Channel Checks"
                  help="Off stops automatic checks without unsubscribing. Manual checks stay available."
                  scope="global"
                  endpoint="/api/task/channel-checks/"
                  schedule={schedules.data.channelChecks}
                  zone={schedules.data.zone}
                  reload={schedules.reload}
                />
                <TaskScheduleRow
                  label="Playlist Checks"
                  name="update_subscribed"
                  tasks={schedules.data.tasks}
                  zone={schedules.data.zone}
                  reload={schedules.reload}
                />
                {settings && (
                  <SwitchSetting
                    id="auto-start"
                    label="Auto Download"
                    help="Downloads new videos as soon as a check finds them. Off leaves them waiting in the queue."
                    checked={settings.subscriptions.auto_start}
                    onSave={value => saveApplicationSetting('subscriptions', 'auto_start', value)}
                  />
                )}
                <TaskScheduleRow
                  label="Download Everything Waiting"
                  help="Catches up on the whole queue, including videos added by hand without starting them. Failed videos are retried once a day for a week."
                  name="download_pending"
                  tasks={schedules.data.tasks}
                  zone={schedules.data.zone}
                  reload={schedules.reload}
                />
              </>
            )}
          </SettingsGroup>
        </>
      }
      right={
        <>
          {downloads && <Limits downloads={downloads} />}
          {admin && downloads && (
            <SettingsGroup title="YouTube Access">
              <CookieSetting />
              <TextSetting
                id="pot-provider-url"
                label="PO Token Provider"
                help="URL of an externally hosted PO token provider. Only use one you trust."
                value={downloads.pot_provider_url ?? ''}
                parse={optionalText}
                placeholder="None"
                onSave={save('pot_provider_url')}
              />
            </SettingsGroup>
          )}
        </>
      }
    />
  );
}
