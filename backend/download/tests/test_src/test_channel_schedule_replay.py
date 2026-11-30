"""Run directly with Python, or as part of the backend pytest suite."""

import json
from datetime import datetime, timezone
from pathlib import Path
from zoneinfo import ZoneInfo

from download.src.channel_schedule import next_fixed_check, schedule


def test_replay():
    examples = (
        Path(__file__).resolve().parents[3] / "docs/channel-schedule.json"
    )
    for case in json.loads(examples.read_text()):
        assert schedule(**case["input"]) == case["output"], case["name"]


def test_fallback_replay_is_staggered_and_bounded():
    now = 1767611700
    channels = [f"fixture-{index}" for index in range(98)]
    deadlines = [
        schedule(now, {}, {}, channel_id=pk)["next_at"] for pk in channels
    ]
    assert len(set(deadlines)) >= 70
    assert all(now < due <= now + 6 * 3600 for due in deadlines)
    for pk, due in zip(channels, deadlines):
        for delay in (0, 59, 120):
            checked = due + delay
            subsequent = schedule(checked, {}, {}, channel_id=pk)["next_at"]
            assert checked < subsequent <= checked + 6 * 3600
            assert subsequent % 60 == 0


def test_fixed_clock_replay():
    zone = ZoneInfo("Europe/Berlin")
    start = datetime(2026, 3, 28, 15, tzinfo=zone)
    cases = (
        ("0 15 *", datetime(2026, 3, 29, 13, tzinfo=timezone.utc)),
        ("0 15 6", datetime(2026, 4, 4, 13, tzinfo=timezone.utc)),
        (
            "custom:30 10,20 6,0",
            datetime(2026, 3, 28, 19, 30, tzinfo=timezone.utc),
        ),
    )
    for cron, expected in cases:
        assert (
            next_fixed_check(cron, start).astimezone(timezone.utc) == expected
        )


if __name__ == "__main__":
    test_replay()
    test_fixed_clock_replay()
