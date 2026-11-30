import { useEffect, useState } from 'react';
import { objectData, requestJson, settingsError } from '../lib/settings';
import { scheduleDraft, scheduleModes, schedulePayload } from '../lib/settingsSchedule';
import { Button } from '../ui/button';
import { Card } from '../ui/card';
import { ScheduleControl } from './ScheduleControl';

const reasons: Record<string, string> = {
  window: 'Predicted publication window',
  fallback: 'No reliable cadence; check within 6 hours',
  checkpoint: '48-hour checkpoint before the predicted window',
  empty_retry: 'Retry after a missed prediction',
  error_retry: 'Retry after a scan error',
};

const failureStages = new Map([
  ['listing', 'listing'],
  ['channel_details', 'channel details'],
  ['video_details', 'individual video details'],
]);
const failureReasons = new Map([
  ['rate_limit', 'rate limited'],
  ['bot', 'bot detection'],
  ['auth', 'authentication required'],
  ['format', 'format unavailable'],
  ['unavailable', 'unavailable'],
  ['incomplete', 'incomplete metadata'],
  ['http', 'HTTP error'],
  ['network', 'network error'],
  ['js-runtime', 'JavaScript runtime error'],
  ['signature', 'signature error'],
  ['members', 'members only'],
  ['private', 'private'],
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

  async function save() {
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
    if (last.outcome === 'skipped') result = 'Skipped — no enabled video types';
    if (last.outcome === 'empty') result = 'Succeeded — no videos returned';
    if (last.outcome === 'success') result = 'Succeeded — videos returned';
    if (last.outcome === 'failed') {
      const stage = failureStages.get(String(last.stage)) ?? 'unknown stage';
      const reason = failureReasons.get(String(last.reason)) ?? 'unknown reason';
      result = `Failed — ${stage}: ${reason}`;
    }
  }
  return (
    <Card className="gap-3 p-4">
      <h3 className="font-semibold">Channel checks</h3>
      <p className="text-sm text-muted-foreground">
        Off stops automatic checks without unsubscribing. Manual scans are still available.
      </p>
      {effective && (
        <div className="text-sm" aria-live="polite">
          <p>
            Effective schedule: {scheduleModes[effective]} (
            {current?.source === 'global' ? 'global setting' : 'channel override'})
          </p>
          <p>
            {effective === 'off'
              ? 'Automatic checks are off.'
              : current?.subscribed === false
                ? 'Not subscribed.'
                : due
                  ? `Next due: ${due}`
                  : effective === 'auto'
                    ? 'Prediction pending — awaiting an automatic check.'
                    : 'Next check pending.'}
          </p>
          {result && <p>Last check: {result}</p>}
          {effective === 'auto' &&
            due &&
            typeof current?.reason === 'string' &&
            reasons[current.reason] && <p>Reason: {reasons[current.reason]}</p>}
        </div>
      )}
      {current && typeof current.timezone === 'string' ? (
        <form
          className="space-y-3"
          onSubmit={event => {
            event.preventDefault();
            void save();
          }}
        >
          <ScheduleControl
            key={loaded}
            scope="channel"
            zone={current.timezone}
            schedule={schedule}
            onChange={setSchedule}
            disabled={pending}
          />
          <Button type="submit" disabled={pending}>
            {pending ? 'Saving…' : 'Save schedule'}
          </Button>
        </form>
      ) : (
        !error && <p role="status">Loading channel schedule…</p>
      )}
      {message && <p role="status">{message}</p>}
      {error && <p role="alert">{error}</p>}
    </Card>
  );
}
