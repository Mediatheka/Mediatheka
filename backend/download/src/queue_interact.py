"""Interact with ORM-backed pending downloads."""

import time

from common.src.domain import download_data
from common.src.runtime import RuntimeQueue
from django.db import transaction
from download.models import Download


def record_download_failure(youtube_id, message, task_id=None):
    """Record a retryable failure on an existing pending item."""
    item = Download.objects.filter(pk=youtube_id, status="pending").first()
    if item:
        now = int(time.time())
        item.metadata["message"] = message
        item.metadata.setdefault("first_failed_at", now)
        item.metadata["last_failed_at"] = now
        item.metadata.pop("retry_task_id", None)
        if task_id:
            item.metadata["retry_task_id"] = task_id
        item.save(update_fields=["metadata"])


def clear_failure(item):
    """Forget a failed download; a retry by hand starts over."""
    for key in (
        "message",
        "retry_task_id",
        "first_failed_at",
        "last_failed_at",
    ):
        item.metadata.pop(key, None)


class PendingInteract:
    """Update pending download rows and their leased queue entries."""

    def __init__(self, youtube_id=False, status=False):
        self.youtube_id = youtube_id
        self.status = status
        self.queue = RuntimeQueue("download:pending")

    @transaction.atomic
    def delete_item(self, print_error: bool = True) -> None:
        Download.objects.filter(pk=self.youtube_id).delete()
        self.queue.discard(self.youtube_id)

    @transaction.atomic
    def delete_bulk(self, channel_id: str | None, vid_type: str | None):
        query = Download.objects.filter(status=self.status)
        if channel_id:
            query = query.filter(channel_id=channel_id)
        if vid_type:
            query = query.filter(video_type=vid_type)
        ids = list(query.values_list("pk", flat=True))
        query.delete()
        for item_id in ids:
            self.queue.discard(item_id)

    @transaction.atomic
    def update_bulk(
        self,
        channel_id: str | None,
        vid_type: str | None,
        new_status: str,
        error: bool | None = None,
    ):
        query = Download.objects.filter(status=self.status)
        if channel_id:
            query = query.filter(channel_id=channel_id)
        if vid_type:
            query = query.filter(video_type=vid_type)
        if error is not None:
            query = (
                query.filter(metadata__has_key="message")
                if error
                else query.exclude(metadata__has_key="message")
            )
        for item in query:
            if new_status == "priority":
                item.status = "pending"
                item.metadata["auto_start"] = True
                clear_failure(item)
            elif new_status == "clear_error":
                clear_failure(item)
            else:
                item.status = new_status
                # A status set by hand is the user's decision.
                item.metadata.pop("ignore_reason", None)
            item.save(update_fields=["status", "metadata"])
            if item.status == "pending" and "message" not in item.metadata:
                self.queue.add(item.pk)
            elif item.status == "ignore":
                self.queue.discard(item.pk)

    @transaction.atomic
    def update_status(self):
        item = Download.objects.filter(pk=self.youtube_id).first()
        if not item:
            return
        if self.status == "priority":
            item.status = "pending"
            item.metadata["auto_start"] = True
            clear_failure(item)
        else:
            item.status = self.status
            # A status set by hand is the user's decision.
            item.metadata.pop("ignore_reason", None)
        item.save(update_fields=["status", "metadata"])
        if item.status == "pending" and "message" not in item.metadata:
            self.queue.add(item.pk)
        elif item.status == "ignore":
            self.queue.discard(item.pk)

    def get_item(self):
        item = Download.objects.filter(pk=self.youtube_id).first()
        return (download_data(item), 200) if item else ({}, 404)

    def get_channel(self):
        item = Download.objects.filter(channel_id=self.youtube_id).first()
        return {
            "channel_id": self.youtube_id,
            "channel_name": (
                item.metadata.get("channel_name", "NA") if item else "NA"
            ),
        }
