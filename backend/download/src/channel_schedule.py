"""Pure UTC channel scheduling; see docs/channel-schedule.json for replays."""

from datetime import date, datetime, timezone
from hashlib import sha256
from statistics import median_low


def next_fixed_check(cron, at):
    """Next fixed wall-clock slot, strictly after the supplied instant."""
    from croniter import croniter

    minute, hour, weekday = cron.removeprefix("custom:").split()
    return croniter(f"{minute} {hour} * * {weekday}", at).get_next(datetime)


HOUR = 3600
DAY = 24 * HOUR


def fallback_due(now, channel_id):
    """Next UTC minute on a stable six-hour phase; no launch-time herd."""
    interval = 6 * HOUR
    phase = int.from_bytes(sha256(channel_id.encode()).digest()[:4]) % 360 * 60
    return now + ((phase - now) % interval or interval)


def _interval(history, now):
    oldest = datetime.fromtimestamp(now - 90 * DAY, timezone.utc).date()
    values = [
        v
        for v in history.values()
        if v and date.fromisoformat(v[:10]) >= oldest
    ]
    precise = {
        int(datetime.fromisoformat(v).timestamp())
        for v in values
        if len(v) > 10
    }
    days = {
        (date.fromisoformat(v[:10]).toordinal() - 719163) * DAY for v in values
    }
    return _fit(precise, now, False) or _fit(days, now, True)


def _fit(samples, now, daily):
    times = sorted(t for t in samples if now - 90 * DAY <= t <= now)[-8:]
    gaps = [b - a for a, b in zip(times, times[1:])]
    if len(gaps) < 3:
        return None
    tolerance = DAY if daily else HOUR
    # Hold out the newest two gaps: both must match predictions made
    # using only the earlier gaps, rather than fitting the entire series.
    if not all(
        abs(gaps[i] - median_low(gaps[:i])) <= tolerance for i in (-2, -1)
    ):
        return None
    interval = median_low(gaps)
    if interval < (DAY if daily else 4 * HOUR):
        return None
    return times[-1], interval, daily


def _matches(value, start, end):
    if not value:
        return False
    if len(value) == 10:
        # A date-only result can confirm a whole-day prediction, not an hour.
        instant = (date.fromisoformat(value).toordinal() - 719163) * DAY
        return start <= instant and instant + DAY <= end
    return start <= datetime.fromisoformat(value).timestamp() < end


def _outcome(now, prediction, discovered, failed):
    if failed:
        return "error"
    if prediction and any(
        _matches(v, *prediction[:2]) for v in discovered.values()
    ):
        return "hit"
    if discovered:
        return "surprise"
    if not prediction or now < prediction[1]:
        return "quiet"
    if now > prediction[1] + 2 * HOUR:
        return "late"
    return "quiet" if prediction[2] else "miss"


def schedule(
    checked_at,
    history,
    discovered,
    prediction=None,
    failed=False,
    *,
    skipped=False,
    channel_id="",
):
    """Return the check record and the next plan. Windows are half-open."""
    now = checked_at
    outcome = (
        "skipped" if skipped else _outcome(now, prediction, discovered, failed)
    )
    retry = outcome in {"miss", "surprise"} and (
        prediction
        and not prediction[2]
        and prediction[1] <= now <= prediction[1] + 2 * HOUR
    )
    if failed or retry:
        upcoming = [*prediction[:2], True] if retry else prediction
        delay, reason = HOUR, "empty_retry" if retry else "error_retry"
    else:
        upcoming, delay, reason = _next_window(now, history)
        if (
            prediction
            and now < prediction[1]
            and outcome in {"quiet", "skipped"}
        ):
            upcoming = prediction
            delay, reason = prediction[1] + HOUR // 4 - now, "window"
    if reason == "fallback":
        delay = fallback_due(now, channel_id) - now
    if delay > 48 * HOUR:
        delay, reason = 48 * HOUR, "checkpoint"
    return {
        "checked_at": now,
        "prediction": prediction,
        "discovered": discovered,
        "outcome": outcome,
        "next_at": now + delay,
        "next_prediction": upcoming,
        "reason": reason,
    }


def _next_window(now, history):
    cadence = _interval(history, now)
    if not cadence:
        return None, 48 * HOUR, "fallback"
    anchor, interval, daily = cadence
    # An old series with no recent release must not predict forever.
    if now - anchor > max(7 * DAY, 2 * interval):
        return None, 48 * HOUR, "fallback"
    before, after = (0, DAY) if daily else (HOUR, HOUR)
    center = anchor + max(1, (now - anchor - after) // interval + 1) * interval
    end = center + after
    return [center - before, end, False], end + HOUR // 4 - now, "window"
