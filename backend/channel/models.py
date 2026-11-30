"""Archived channel metadata."""

from django.conf import settings
from django.contrib.postgres.indexes import GinIndex
from django.contrib.postgres.search import SearchVector
from django.db import models


class Channel(models.Model):
    id = models.CharField(primary_key=True, max_length=64)
    name = models.TextField(default="")
    description = models.TextField(default="", null=True)
    active = models.BooleanField(default=True, db_index=True)
    subscribed = models.BooleanField(default=False, db_index=True)
    last_refresh = models.BigIntegerField(default=0)
    overrides = models.JSONField(default=dict)
    metadata = models.JSONField(default=dict)
    check_policy = models.CharField(max_length=128, default="inherit")
    check_generation = models.PositiveBigIntegerField(default=0)
    next_subscription_check = models.DateTimeField(null=True, db_index=True)
    subscription_schedule = models.JSONField(default=dict)

    class Meta:
        ordering = ["name", "id"]
        indexes = [
            GinIndex(
                SearchVector("name", "description", config="english"),
                name="channel_text_fts",
            )
        ]


class ChannelFollow(models.Model):
    """Regular user's library membership; never affects downloads."""

    account = models.ForeignKey(
        settings.AUTH_USER_MODEL,
        on_delete=models.CASCADE,
        related_name="channel_follows",
    )
    channel = models.ForeignKey(
        Channel, on_delete=models.CASCADE, related_name="follows"
    )
    created_at = models.DateTimeField(auto_now_add=True)

    class Meta:
        constraints = [
            models.UniqueConstraint(
                fields=["account", "channel"], name="channel_follow_key"
            )
        ]


class ChannelRequest(models.Model):
    """A regular user's ask for admins to add a channel to the index.

    Duplicate asks for the same channel merge into one pending row;
    `requesters` (a plain M2M, includes `requested_by`) lists everyone who
    gets a ChannelFollow once the channel exists. `channel_id` stays null
    while a handle/`/c/`/`/user/` URL is unresolved: resolving needs the
    network, so it happens in the subscribe task after approval.
    """

    PENDING, APPROVED, REJECTED = "pending", "approved", "rejected"
    STATUSES = [(PENDING, PENDING), (APPROVED, APPROVED), (REJECTED, REJECTED)]

    channel_id = models.CharField(
        max_length=64, null=True, blank=True, db_index=True
    )
    url = models.CharField(max_length=300)
    requested_by = models.ForeignKey(
        settings.AUTH_USER_MODEL,
        on_delete=models.CASCADE,
        related_name="channel_requests",
    )
    requesters = models.ManyToManyField(
        settings.AUTH_USER_MODEL, related_name="channel_request_memberships"
    )
    status = models.CharField(
        max_length=16, choices=STATUSES, default=PENDING, db_index=True
    )
    reason = models.CharField(max_length=500, blank=True, default="")
    created_at = models.DateTimeField(auto_now_add=True)
    decided_at = models.DateTimeField(null=True, blank=True)
    decided_by = models.ForeignKey(
        settings.AUTH_USER_MODEL,
        null=True,
        blank=True,
        on_delete=models.SET_NULL,
        related_name="channel_requests_decided",
    )
    # chosen at approval, applied once the channel is indexed (see
    # channel.src.presets); null = global default
    preset = models.CharField(max_length=16, null=True, blank=True)
    preset_size = models.PositiveIntegerField(null=True, blank=True)
    # set once requesters were followed; later unfollows are not undone
    followed_at = models.DateTimeField(null=True, blank=True)

    class Meta:
        ordering = ["created_at", "id"]
        constraints = [
            models.UniqueConstraint(
                fields=["channel_id"],
                condition=models.Q(status="pending", channel_id__isnull=False),
                name="channel_request_one_pending",
            )
        ]
