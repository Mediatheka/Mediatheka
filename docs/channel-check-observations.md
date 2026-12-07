# Seven-day automatic discovery comparison

Use a read-only PostgreSQL transaction. The following exports only sanitized observations for one UTC half-open window; set `start_utc` and `end_utc` in `psql` to explicit instants seven days apart, and collect promptly after the window closes (rows expire after eight days).

```sql
WITH observations AS MATERIALIZED (
    SELECT value::jsonb AS observation
    FROM runtime_value
    WHERE key LIKE 'channel-check-observation:%' AND expires_at > now()
)
SELECT observation FROM observations
WHERE (observation->>'checked_at')::bigint >= extract(epoch FROM :'start_utc'::timestamptz)
  AND (observation->>'checked_at')::bigint <  extract(epoch FROM :'end_utc'::timestamptz);
```

Each row is a completed, persisted Auto check, not a tab request. Report total rows, skips separately, and failed/rate-limited checks over non-skipped checks. A rate-limit reason is a classified observed failure, not a count of HTTP requests. Interrupted or superseded checks are not represented. Report the exact-delay sample count and distribution from `delay_seconds`; include the counts of date-only, unknown and unusable exact timestamps in the discovery denominator. Delays use the recorded check-start instant and are not download completion times. For a like-for-like comparison, also take a final latest-check snapshot using the same baseline query; the baseline snapshot is not a historical failure-rate denominator.

## Check plan since #88

The Auto plan (`server/src/features/subscriptions/check-plan.ts`, replays in `docs/channel-schedule.json`) fits a precise two-hour window when upload gaps vary by at most an eighth of the interval (at least an hour); wider spreads fall back to whole-day windows. After an empty precise window it retries after an hour as before, then keeps checking every hour (every two hours for cadences longer than two days) until a quarter of the interval has passed since the window ended, unless the cycle's upload was found just outside the window. A whole-day window is checked an hour and a quarter after the channel's usual UTC upload time of day (the median of its last eight exact upload times), then hourly for six hours, and once more a quarter hour after the day ends; without exact upload times only that last check remains.

This changes what observations show: follow-up checks of a retried window are `quiet`, never `late`, and channels with missed windows record more rows. Without request errors a channel is checked at most 14 times per UTC day (a cadence just under two days whose series goes stale on the day of its follow-ups); a four-hour cadence stays at 12. Error retries remain hourly. For comparison with the numbers in #88, report the delay distribution of the seven days after deployment.
