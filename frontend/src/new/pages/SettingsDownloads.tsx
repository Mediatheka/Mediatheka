import { useEffect, useState } from 'react';
import useIsAdmin from '../../functions/useIsAdmin';
import loadIgnoredSummary from '../../api/loader/loadIgnoredSummary';
import type { AppSettingsConfigType } from '../../api/loader/loadAppsettingsConfig';
import { saveApplicationSetting } from '../lib/settingsApplication';
import {
  megabytesText,
  optionalMegabytes,
  optionalText,
  optionalWhole,
} from '../lib/settingsValues';
import { useApplicationSettings } from '../lib/useApplicationSettings';
import { assertIgnoredSummary, IGNORE_GROUPS, type IgnoredSummary } from '../lib/download';
import { errorMessage } from '../videoMetadata';
import { useSchedules } from '../lib/useSchedules';
import { CookieSetting } from '../components/CookieSetting';
import { FormatSettings } from '../components/FormatSettings';
import { IgnoredChannelList } from '../components/ChannelIgnored';
import { ScheduleRow, TaskScheduleRow } from '../components/ScheduleRow';
import { SubscriptionSettings } from '../components/SubscriptionSettings';
import {
  SelectSetting,
  SettingsColumns,
  SettingsGroup,
  SettingsLoad,
  SettingsRow,
  SwitchSetting,
  TextSetting,
} from '../components/SettingsRows';

type Downloads = AppSettingsConfigType['downloads'];
const save = (key: keyof Downloads) => (value: string | number | boolean | null) =>
  saveApplicationSetting('downloads', key, value);

function Media({ downloads }: { downloads: Downloads }) {
  return (
    <SettingsGroup title="Media">
      <FormatSettings format={downloads.format} formatSort={downloads.format_sort} />
      <SwitchSetting
        id="sponsorblock"
        label="SponsorBlock"
        help="Channels can override this."
        checked={downloads.integrate_sponsorblock}
        onSave={save('integrate_sponsorblock')}
      />
    </SettingsGroup>
  );
}

function Subtitles({ downloads }: { downloads: Downloads }) {
  return (
    <SettingsGroup title="Subtitles">
      <TextSetting
        id="subtitle"
        label="Languages"
        help="Comma-separated language codes, for example en, de, zh-Hans. Blank downloads none."
        value={downloads.subtitle ?? ''}
        parse={optionalText}
        placeholder="None"
        onSave={save('subtitle')}
      />
      <SelectSetting
        id="subtitle-source"
        label="Source"
        value={downloads.subtitle_source || 'user'}
        options={[
          ['user', 'Uploaded'],
          ['auto', 'Auto-generated fallback'],
        ]}
        onSave={save('subtitle_source')}
      />
      <SwitchSetting
        id="subtitle-index"
        label="Index subtitles"
        help="Makes subtitle text searchable."
        checked={downloads.subtitle_index}
        onSave={save('subtitle_index')}
      />
    </SettingsGroup>
  );
}

function Limits({ downloads }: { downloads: Downloads }) {
  return (
    <SettingsGroup title="Limits">
      <TextSetting
        id="limit-speed"
        label="Download speed"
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
        label="Restart when slower than"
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
        label="Pause between requests"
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

function IgnoredVideos() {
  const [revision, setRevision] = useState(0);
  const [result, setResult] = useState<{
    revision: number;
    data?: IgnoredSummary;
    error?: string;
  }>();
  useEffect(() => {
    let active = true;
    void loadIgnoredSummary()
      .then(response => {
        const data = assertIgnoredSummary(response);
        if (active) setResult({ revision, data });
      })
      .catch(caught => {
        if (active)
          setResult(previous => ({
            revision,
            data: previous?.data,
            error: errorMessage(caught, 'Could not load ignored videos'),
          }));
      });
    return () => {
      active = false;
    };
  }, [revision]);
  const refresh = () => setRevision(value => value + 1);
  // The last counts stay while a reload runs, so open lists of channels that are not indexed stay open.
  const summary = result?.data;
  const error = result?.revision === revision ? result.error : undefined;
  const number = new Intl.NumberFormat();
  return (
    <SettingsGroup
      title="Ignored videos"
      help="Videos that checks and downloads skip. Each indexed channel lists its own under Filter & Ignore, where they can go back to the queue or be forgotten; those of channels that are not indexed are listed here."
    >
      {!summary || error ? (
        <SettingsLoad name="ignored videos" error={error ?? ''} retry={refresh} />
      ) : null}
      {summary && (
        <>
          <SettingsRow label="Total">
            <span className="text-sm tabular-nums">{number.format(summary.total)}</span>
          </SettingsRow>
          {IGNORE_GROUPS.map(group => (
            <SettingsRow key={group.reason} label={group.label} help={group.help}>
              <span className="text-sm tabular-nums">
                {number.format(summary.reasons[group.reason])}
              </span>
            </SettingsRow>
          ))}
          {summary.channels.length > 0 && (
            <div className="space-y-1 px-4 py-2">
              <h3 className="text-sm font-medium">By channel</h3>
              <IgnoredChannelList channels={summary.channels} refresh={refresh} />
            </div>
          )}
        </>
      )}
    </SettingsGroup>
  );
}

export default function SettingsDownloads() {
  const admin = useIsAdmin();
  const { settings, error, retry } = useApplicationSettings();
  const schedules = useSchedules();
  const downloads = settings?.downloads;
  return (
    <SettingsColumns
      left={
        <>
          {downloads ? (
            <SubscriptionSettings subscriptions={settings.subscriptions} />
          ) : (
            <SettingsGroup title="Subscriptions">
              <SettingsLoad name="settings" error={error} retry={retry} />
            </SettingsGroup>
          )}
          <SettingsGroup title="Checks and downloads">
            {schedules.error || !schedules.data ? (
              <SettingsLoad name="schedules" error={schedules.error} retry={schedules.reload} />
            ) : (
              <>
                <ScheduleRow
                  label="Channel checks"
                  help="Off stops automatic checks without unsubscribing. Manual checks stay available."
                  scope="global"
                  endpoint="/api/task/channel-checks/"
                  schedule={schedules.data.channelChecks}
                  zone={schedules.data.zone}
                  reload={schedules.reload}
                />
                <TaskScheduleRow
                  label="Playlist checks"
                  name="update_subscribed"
                  tasks={schedules.data.tasks}
                  zone={schedules.data.zone}
                  reload={schedules.reload}
                />
                {settings && (
                  <SwitchSetting
                    id="auto-start"
                    label="Auto download"
                    help="Downloads new videos as soon as a check finds them. Off leaves them waiting in the queue."
                    checked={settings.subscriptions.auto_start}
                    onSave={value => saveApplicationSetting('subscriptions', 'auto_start', value)}
                  />
                )}
                <TaskScheduleRow
                  label="Download everything waiting"
                  help="Catches up on the whole queue, including videos added by hand without starting them. Failed videos are retried once a day for a week."
                  name="download_pending"
                  tasks={schedules.data.tasks}
                  zone={schedules.data.zone}
                  reload={schedules.reload}
                />
              </>
            )}
          </SettingsGroup>
          {admin && <IgnoredVideos />}
        </>
      }
      right={
        <>
          {downloads && (
            <>
              <Media downloads={downloads} />
              <Subtitles downloads={downloads} />
              <Limits downloads={downloads} />
            </>
          )}
          {admin && downloads && (
            <SettingsGroup title="YouTube access">
              <CookieSetting />
              <TextSetting
                id="pot-provider-url"
                label="PO token provider"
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
