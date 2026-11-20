"""correct stored media_size from the archived file size, never writes files"""

import os

from common.src.env_settings import EnvironmentSettings
from django.core.management.base import BaseCommand
from video.models import Video


class Command(BaseCommand):
    """sync media_size"""

    help = "Set stored media_size to the on-disk file size where it differs"

    def handle(self, *args, **kwargs):
        """entry point"""
        checked = fixed = missing = 0
        rows = Video.objects.values_list("id", "media_url", "media_size")
        for youtube_id, media_url, stored in rows.iterator():
            checked += 1
            if not media_url:
                missing += 1
                continue

            path = os.path.join(EnvironmentSettings.MEDIA_DIR, media_url)
            if not os.path.isfile(path):
                missing += 1
                continue

            size = os.path.getsize(path)
            if size != stored:
                Video.objects.filter(pk=youtube_id).update(media_size=size)
                fixed += 1

        self.stdout.write(
            f"checked {checked}, fixed {fixed}, missing {missing}"
        )
