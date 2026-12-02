"""
Functionality:
- read and write config
- persist application configuration in PostgreSQL
"""

from typing import Literal, TypedDict

from appsettings.models import ApplicationSettings
from common.src.runtime import RuntimeStore
from django.conf import settings
from django.db import transaction


class SubscriptionsConfigType(TypedDict):
    """describes subscriptions config"""

    channel_size: int
    live_channel_size: int
    shorts_channel_size: int
    auto_start: bool
    podcast_detection: bool
    default_preset: Literal["archive_all", "keep_latest", "custom"]
    default_keep_latest: int


class DownloadsConfigType(TypedDict):
    """describes downloads config"""

    limit_speed: int | None
    sleep_interval: int | None
    format: str | None
    format_sort: str | None
    subtitle: str | None
    subtitle_source: Literal["user", "auto"] | None
    subtitle_index: bool
    cookie_import: bool
    pot_provider_url: str | None
    throttledratelimit: int | None
    integrate_sponsorblock: bool


class ApplicationConfigType(TypedDict):
    """describes application config"""

    enable_snapshot: bool
    enable_cast: bool


class AppConfigType(TypedDict):
    """combined app config type"""

    subscriptions: SubscriptionsConfigType
    downloads: DownloadsConfigType
    application: ApplicationConfigType


class AppConfig:
    """handle application variables"""

    CONFIG_DEFAULTS: AppConfigType = {
        "subscriptions": {
            "channel_size": 50,
            "live_channel_size": 50,
            "shorts_channel_size": 50,
            "auto_start": False,
            "podcast_detection": False,
            # applied to new subscriptions made without an explicit preset
            "default_preset": "keep_latest",
            "default_keep_latest": 30,
        },
        "downloads": {
            "limit_speed": None,
            "sleep_interval": 10,
            "format": None,
            "format_sort": None,
            "subtitle": None,
            "subtitle_source": None,
            "subtitle_index": False,
            "cookie_import": False,
            "pot_provider_url": None,
            "throttledratelimit": None,
            "integrate_sponsorblock": False,
        },
        "application": {
            "enable_snapshot": False,
            "enable_cast": False,
        },
    }

    def __init__(self):
        self.config = self.get_config()

    def get_config(self) -> AppConfigType:
        """get config from PostgreSQL, creating defaults on first access"""
        settings_row, _ = ApplicationSettings.objects.get_or_create(
            pk=1, defaults={"sections": self.CONFIG_DEFAULTS}
        )
        return settings_row.sections

    @transaction.atomic
    def update_config(self, data: dict) -> AppConfigType:
        """Merge updates without overwriting concurrent settings changes."""
        row = ApplicationSettings.objects.select_for_update().get(pk=1)
        new_config = row.sections
        was_detecting = new_config.get("subscriptions", {}).get(
            "podcast_detection", False
        )
        for key, value in data.items():
            if (
                isinstance(value, dict)
                and key in new_config
                and isinstance(new_config[key], dict)
            ):
                new_config[key].update(value)
            else:
                new_config[key] = value

        row.sections = new_config
        row.save(update_fields=["sections"])

        if not was_detecting and new_config.get("subscriptions", {}).get(
            "podcast_detection", False
        ):
            from task.jobs import enqueue_task

            enqueue_task("refresh_podcasts")

        self.config = new_config

        return new_config

    @staticmethod
    def _fail_message(message_line):
        """notify our failure"""
        key = "message:setting"
        message = {
            "status": key,
            "group": "setting:application",
            "level": "error",
            "title": "Cookie import failed",
            "messages": [message_line],
            "id": "0000",
        }
        RuntimeStore().set_message(key, message=message, expire=True)

    def sync_defaults(self):
        """sync defaults at startup, needs to be called with __new__"""
        settings_row, _ = ApplicationSettings.objects.get_or_create(
            pk=1, defaults={"sections": self.CONFIG_DEFAULTS}
        )
        return settings_row.sections

    def add_new_defaults(self) -> list[str]:
        """Add newly introduced settings at startup."""
        updated = []
        for key, value in self.CONFIG_DEFAULTS.items():
            if key not in self.config:
                # complete new key
                self.update_config({key: value})
                updated.append(str({key: value}))
                continue

            for sub_key, sub_value in value.items():  # type: ignore
                if sub_key not in self.config[key]:
                    # new partial key
                    to_update = {key: {sub_key: sub_value}}
                    self.update_config(to_update)
                    updated.append(str(to_update))

        return updated

    @transaction.atomic
    def clear_old_keys(self) -> list[str]:
        """Remove obsolete keys without overwriting concurrent updates."""
        row = ApplicationSettings.objects.select_for_update().get(pk=1)
        self.config = row.sections
        cleared = []
        for key in list(self.config.keys()):
            if key not in self.CONFIG_DEFAULTS:
                # complete key removed
                value = self.config.pop(key)
                cleared.append(str({key: value}))
                continue

            expected_keys = set(self.CONFIG_DEFAULTS[key])  # type: ignore
            is_keys = set(list(self.config[key].keys()))

            for to_delete in is_keys - expected_keys:
                self.config[key].pop(to_delete)
                cleared.append(f"{key}.{to_delete}")

        if not cleared:
            return []

        row.sections = self.config
        row.save(update_fields=["sections"])

        return cleared


class ReleaseVersion:
    """Embedded fork build identity; updates are delivered through edge CI."""

    def get_local_version(self) -> str:
        return settings.APP_VERSION

    def get_update(self):
        return None

    def check(self):
        # Drain old queued jobs without contacting upstream.
        return None
