"""Channel requests: input validation and fulfillment."""

import re
from urllib.parse import urlparse

from channel.models import Channel, ChannelFollow, ChannelRequest
from django.db import IntegrityError, transaction
from django.db.models import Q
from django.utils import timezone

MAX_PENDING_PER_USER = 20
MAX_URL_LENGTH = 300
HOSTS = {"youtube.com", "www.youtube.com", "m.youtube.com"}
TABS = {
    "featured",
    "videos",
    "shorts",
    "streams",
    "live",
    "playlists",
    "about",
}
ID_RE = re.compile(r"UC[A-Za-z0-9_-]{22}")
HANDLE_RE = re.compile(r"@[\w.-]{3,100}")
NAME_RE = re.compile(r"[\w.%-]{1,100}")
BASE = "https://www.youtube.com/"


def _path_segments(value: str) -> list[str]:
    """Split a bare handle or a YouTube URL into path segments."""
    if value.startswith("@"):
        return [value]
    parsed = urlparse(value if "://" in value else f"https://{value}")
    if parsed.scheme not in ("http", "https"):
        raise ValueError("invalid channel address")
    if parsed.username or parsed.password or parsed.port:
        raise ValueError("invalid channel address")
    if (parsed.hostname or "").lower() not in HOSTS:
        raise ValueError("not a YouTube channel address")
    return parsed.path.strip("/").split("/")


def parse_channel_input(raw: str) -> tuple[str, str | None]:
    """Return (canonical url, channel ID or None). No network.

    Only YouTube channel forms pass: `UC…` ID, `@handle`, and URLs of
    `/channel/UC…`, `/@handle`, `/c/name`, `/user/name` (optional tab).
    Anything else raises ValueError.
    """
    value = (raw or "").strip()
    if not value or len(value) > MAX_URL_LENGTH or re.search(r"\s", value):
        raise ValueError("invalid channel address")
    if ID_RE.fullmatch(value):
        return f"{BASE}channel/{value}", value
    segments = _path_segments(value)
    if len(segments) > 1 and segments[-1] in TABS:
        segments = segments[:-1]
    if len(segments) == 1 and HANDLE_RE.fullmatch(segments[0]):
        return f"{BASE}{segments[0]}", None
    if len(segments) == 2 and NAME_RE.fullmatch(segments[1]):
        if segments[0] == "channel" and ID_RE.fullmatch(segments[1]):
            return f"{BASE}channel/{segments[1]}", segments[1]
        if segments[0] in ("c", "user"):
            return f"{BASE}{segments[0]}/{segments[1]}", None
    raise ValueError("not a YouTube channel address")


class TooManyRequests(Exception):
    """User reached the pending request cap."""


def create_request(user, raw: str):
    """Return (kind, payload): indexed -> channel ID (user now follows it),
    merged/created -> the ChannelRequest. Raises ValueError, TooManyRequests.
    """
    url, channel_id = parse_channel_input(raw)
    try:
        return _create(user, url, channel_id)
    except IntegrityError:
        # lost a race on the one-pending-per-channel constraint: merge
        return _create(user, url, channel_id)


def _create(user, url, channel_id):
    if channel_id and Channel.objects.filter(pk=channel_id).exists():
        ChannelFollow.objects.get_or_create(
            account_id=user.pk, channel_id=channel_id
        )
        return "indexed", channel_id
    with transaction.atomic():
        match = Q(channel_id=channel_id) if channel_id else Q(url__iexact=url)
        existing = ChannelRequest.objects.filter(
            match, status=ChannelRequest.PENDING
        ).first()
        if existing and existing.requesters.filter(pk=user.pk).exists():
            return "merged", existing
        pending = ChannelRequest.objects.filter(
            status=ChannelRequest.PENDING, requesters=user
        ).count()
        if pending >= MAX_PENDING_PER_USER:
            raise TooManyRequests
        if existing:
            existing.requesters.add(user)
            return "merged", existing
        created = ChannelRequest.objects.create(
            channel_id=channel_id, url=url, requested_by=user
        )
        created.requesters.add(user)
        return "created", created


def decide(
    request_obj,
    admin,
    approved: bool,
    reason: str = "",
    preset: str | None = None,
    preset_size: int | None = None,
):
    """Record the decision on a pending request."""
    request_obj.preset = preset if approved else None
    request_obj.preset_size = preset_size if approved else None
    request_obj.status = (
        ChannelRequest.APPROVED if approved else ChannelRequest.REJECTED
    )
    request_obj.reason = reason
    request_obj.decided_at = timezone.now()
    request_obj.decided_by = admin
    request_obj.save()


def fulfil_requests(channel_id: str, source: str | None = None) -> bool:
    """Follow the channel for every requester of approved, unfollowed
    requests matching it, and apply the preset chosen at approval once.
    `source` is the address the subscribe task was started with; it
    resolves requests whose channel ID was still unknown. Idempotent:
    `followed_at` stops later resubscribes re-following users who
    unfollowed or re-applying the preset. Returns whether an approved
    request exists for the channel, i.e. approval already decided its preset.
    """
    from appsettings.src.config import AppConfig
    from channel.src.presets import apply_default, apply_preset

    match = Q(channel_id=channel_id)
    if source:
        match |= Q(channel_id__isnull=True, url__iexact=source)
    # The approve view and the subscribe worker can both get here; the row
    # lock serialises them and the recheck makes the loser a no-op. Preset,
    # queued job, follows and `followed_at` commit together.
    with transaction.atomic():
        approved = list(
            ChannelRequest.objects.select_for_update()
            .filter(match, status=ChannelRequest.APPROVED)
            .order_by("pk")
        )
        for item in approved:
            if item.followed_at:
                continue
            config = AppConfig().config
            if item.preset:
                apply_preset(channel_id, item.preset, item.preset_size, config)
            else:
                apply_default(channel_id, config)
            for account_id in item.requesters.values_list("pk", flat=True):
                ChannelFollow.objects.get_or_create(
                    account_id=account_id, channel_id=channel_id
                )
            item.channel_id = channel_id
            item.followed_at = timezone.now()
            item.save(update_fields=["channel_id", "followed_at"])
    return bool(approved)
