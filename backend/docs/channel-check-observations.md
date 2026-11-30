# Seven-day automatic discovery comparison

Use a read-only PostgreSQL transaction. The following exports only sanitized observations for one UTC half-open window; set `start_utc` and `end_utc` in `psql` to explicit instants seven days apart, and collect promptly after the window closes (rows expire after eight days).

```sql
WITH observations AS MATERIALIZED (
    SELECT value::jsonb AS observation
    FROM common_runtimevalue
    WHERE key LIKE 'channel-check-observation:%' AND expires_at > now()
)
SELECT observation FROM observations
WHERE (observation->>'checked_at')::bigint >= extract(epoch FROM :'start_utc'::timestamptz)
  AND (observation->>'checked_at')::bigint <  extract(epoch FROM :'end_utc'::timestamptz);
```

Each row is a completed, persisted Auto check, not a tab request. Report total rows, skips separately, and failed/rate-limited checks over non-skipped checks. A rate-limit reason is a classified observed failure, not a count of HTTP requests. Interrupted or superseded checks are not represented. Report the exact-delay sample count and distribution from `delay_seconds`; include the counts of date-only, unknown and unusable exact timestamps in the discovery denominator. Delays use the recorded check-start instant and are not download completion times. For a like-for-like comparison, also take a final latest-check snapshot using the same baseline query; the baseline snapshot is not a historical failure-rate denominator.
