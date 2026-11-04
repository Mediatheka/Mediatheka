"""Channel presets: named shortcuts over the per-channel overrides.

`archive_all` and `keep_latest` only touch `rolling_window_size`; the shown
preset is derived from the stored overrides (see `derive_preset`), so no
extra state exists. `custom` changes nothing.
"""

from channel.models import Channel
from django.db import transaction

ARCHIVE_ALL = "archive_all"
KEEP_LATEST = "keep_latest"
CUSTOM = "custom"
PRESETS = (ARCHIVE_ALL, KEEP_LATEST, CUSTOM)
DEFAULT_KEEP_LATEST = 30


def default_preset(config) -> tuple[str, int]:
    """Global default for new subscriptions; tolerates configs stored
    before the keys existed."""
    subs = config.get("subscriptions", {})
    return (
        subs.get("default_preset", KEEP_LATEST),
        subs.get("default_keep_latest", DEFAULT_KEEP_LATEST),
    )


def derive_preset(overrides: dict) -> tuple[str, int | None]:
    """Preset implied by stored overrides: any other override is custom,
    else a window is keep_latest, else regular videos are kept forever."""
    window = overrides.get("rolling_window_size")
    if set(overrides) - {"rolling_window_size"}:
        return CUSTOM, window
    if window is not None:
        return KEEP_LATEST, window
    return ARCHIVE_ALL, None


@transaction.atomic
def set_window(channel_id: str, size: int | None) -> None:
    """Set or clear the rolling window of an indexed channel."""
    channel = Channel.objects.select_for_update().filter(pk=channel_id).first()
    if channel is None:
        return
    overrides = dict(channel.overrides)
    if size is None:
        overrides.pop("rolling_window_size", None)
    else:
        overrides["rolling_window_size"] = size
    channel.overrides = overrides
    channel.save(update_fields=["overrides"])


def queue_all_videos(channel_id: str, config) -> None:
    """One-time queue of every regular video; the queue skips ignored and
    already known videos, and honours auto-start."""
    from task.jobs import enqueue_task

    subs = config["subscriptions"]
    enqueue_task(
        "extract_download",
        [
            {
                "type": "channel",
                "url": channel_id,
                "vid_type": "videos",
                "limit": None,
            }
        ],
        auto_start=subs.get("auto_start", False),
        flat=subs.get("extract_flat", False),
    )


def apply_preset(channel_id, preset, size, config) -> None:
    """Apply a validated preset. `size` only matters for keep_latest."""
    if preset == KEEP_LATEST:
        set_window(channel_id, size or DEFAULT_KEEP_LATEST)
    elif preset == ARCHIVE_ALL:
        set_window(channel_id, None)
        queue_all_videos(channel_id, config)
    elif preset != CUSTOM:
        raise ValueError(f"invalid preset: {preset}")


def apply_default(channel_id, config) -> None:
    """Apply the global default preset to a freshly subscribed channel.
    A default window deletes videos, so a configured channel, or one that
    already holds videos, keeps what it has; pick a preset explicitly."""
    from video.models import Video

    channel = Channel.objects.filter(pk=channel_id).first()
    if channel is None or channel.overrides:
        return
    preset, size = default_preset(config)
    if preset == KEEP_LATEST and Video.objects.filter(channel_id=channel_id):
        return
    apply_preset(channel_id, preset, size, config)
