import { useEffect, useState } from 'react';
import { objectData, requestJson, settingsError } from '../lib/settings';
import { scheduleDraft, scheduleModes, schedulePayload } from '../lib/settingsSchedule';
import { ScheduleControl } from './ScheduleControl';
import { SettingsGroup, SettingsRow } from './SettingsRows';

const reasons: Record<string, string> = {
  window: 'Predicted Publication Window',
  fallback: 'No reliable cadence; check within 6 hours',
  checkpoint: '48-Hour Checkpoint Before the Predicted Window',
  empty_retry: 'Retry After a Missed Prediction',
  error_retry: 'Retry After a Check Error',
  expiry: 'Moved earlier: a queued episode is about to leave the Mediathek',
};

const failureStages = new Map([
  ['listing', 'Listing'],
  ['channel_details', 'Channel Details'],
  ['video_details', 'Individual Video Details'],
]);
const failureReasons = new Map([
  ['rate_limit', 'Rate Limited'],
  ['bot', 'Bot Detection'],
  ['auth', 'Authentication Required'],
  ['format', 'Format Unavailable'],
  ['unavailable', 'Unavailable'],
  ['incomplete', 'Incomplete Metadata'],
  ['http', 'HTTP Error'],
  ['network', 'Network Error'],
  ['js-runtime', 'JavaScript Runtime Error'],
  ['signature', 'Signature Error'],
  ['members', 'Members-Only'],
  ['private', 'Private'],
]);

export function ChannelCheckSchedule({
  channelId,
  revision,
}: {
  channelId: string;
  revision?: number;
}) {
  const endpoint = `/api/channel/${encodeURIComponent(channelId)}/schedule/`;
  const [current, setCurrent] = useState<Record<string, unknown>>();
  const [schedule, setSchedule] = useState('');
  const [pending, setPending] = useState(false);
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');
  const [loaded, setLoaded] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    requestJson(endpoint, { signal: controller.signal })
      .then(data => {
        if (controller.signal.aborted) return;
        const record = objectData(data);
        if (typeof record.schedule !== 'string' || typeof record.timezone !== 'string')
          throw new Error('Invalid channel schedule returned by server.');
        setCurrent(record);
        setSchedule(record.schedule);
        setLoaded(value => value + 1);
        setError('');
      })
      .catch(error => {
        if (!controller.signal.aborted) setError(settingsError(error));
      });
    return () => controller.abort();
  }, [endpoint, revision]);

  async function save(schedule: string) {
    setPending(true);
    setError('');
    setMessage('');
    try {
      const record = objectData(
        await requestJson(endpoint, {
          method: 'POST',
          body: JSON.stringify(schedulePayload(schedule)),
        }),
      );
      setCurrent(record);
      setSchedule(schedule);
      setMessage('Schedule saved.');
    } catch (error) {
      setError(settingsError(error));
    } finally {
      setPending(false);
    }
  }

  const effective =
    typeof current?.effective === 'string' ? scheduleDraft(current.effective).mode : undefined;
  const due =
    typeof current?.next_due === 'string' ? current.next_due.slice(0, 16).replace('T', ' ') : '';
  const value = current?.last_check;
  let result = '';
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    const last = objectData(value);
    if (last.outcome === 'skipped') result = 'Skipped — no video type is on';
    if (last.outcome === 'empty') result = 'Succeeded — no videos returned';
    if (last.outcome === 'success') result = 'Succeeded — videos returned';
    if (last.outcome === 'failed') {
      const stage = failureStages.get(String(last.stage)) ?? 'Unknown Stage';
      const reason = failureReasons.get(String(last.reason)) ?? 'Unknown Reason';
      result = `Failed — ${stage}: ${reason}`;
    }
  }
  const status =
    effective === 'off'
      ? 'Automatic checks are off.'
      : current?.subscribed === false
        ? 'Not Subscribed'
        : due
          ? due
          : effective === 'auto'
            ? 'Prediction Pending — awaiting an automatic check.'
            : 'Next Check Pending';
  const why =
    effective === 'auto' && due && typeof current?.reason === 'string'
      ? reasons[current.reason]
      : undefined;
  return (
    <div data-slot="channel-checks" className="space-y-2">
      <SettingsGroup
        title="Channel Checks"
        help="Off stops automatic checks without unsubscribing. Manual checks stay available."
      >
        <SettingsRow
          label="Schedule"
          detail={
            effective &&
            `${scheduleModes[effective]} (${current?.source === 'global' ? 'Global Setting' : 'Channel Override'})`
          }
        >
          {current && typeof current.timezone === 'string' ? (
            <ScheduleControl
              key={loaded}
              label="Channel Checks"
              scope="channel"
              zone={current.timezone}
              schedule={schedule}
              onSave={value => void save(value)}
              disabled={pending}
            />
          ) : (
            !error && (
              <span role="status" className="text-sm text-muted-foreground">
                Loading channel schedule…
              </span>
            )
          )}
        </SettingsRow>
        {effective && (
          <div aria-live="polite" className="divide-y">
            <SettingsRow label="Next Check">
              <span className="text-sm text-muted-foreground tabular-nums">{status}</span>
            </SettingsRow>
            {why && (
              <SettingsRow label="Reason">
                <span className="text-sm text-muted-foreground">{why}</span>
              </SettingsRow>
            )}
            {result && (
              <SettingsRow label="Last Check">
                <span className="text-sm text-muted-foreground">{result}</span>
              </SettingsRow>
            )}
          </div>
        )}
      </SettingsGroup>
      {message && (
        <p role="status" className="px-1 text-sm text-muted-foreground">
          {message}
        </p>
      )}
      {error && (
        <p role="alert" className="px-1 text-sm">
          {error}
        </p>
      )}
    </div>
  );
}
