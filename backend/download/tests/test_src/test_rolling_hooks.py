"""Rolling admission, cleanup and scan boundaries."""

import importlib
from unittest.mock import patch

import pytest
from channel.src.index import YoutubeChannel
from download.src.subscriptions import ChannelSubscription


def test_settings_persist_reset_without_losing_other_values():
    channel = object.__new__(YoutubeChannel)
    channel.json_data = {"channel_overwrites": {"download_format": "best"}}
    channel.set_overwrites({"rolling_window_size": 3})
    assert channel.get_overwrites()["rolling_window_size"] == 3
    channel.set_overwrites({"rolling_window_size": None})
    assert channel.get_overwrites() == {"download_format": "best"}
    # null on an absent key is a no-op, never a stored null
    channel.set_overwrites({"rolling_window_size": None})
    assert channel.get_overwrites() == {"download_format": "best"}


def test_window_overrides_scan_depth_without_enabling_other_tabs():
    scanner = object.__new__(ChannelSubscription)
    scanner.config = {"subscriptions": {"channel_size": 0}}
    queries = scanner._process_channel_urls(
        [
            {
                "channel_id": "c",
                "channel_tabs": ["videos"],
                "channel_overwrites": {"rolling_window_size": 30},
            }
        ]
    )
    assert queries == []


def test_no_new_download_scan_still_reconciles():
    scanner = object.__new__(ChannelSubscription)
    scanner.config = {"subscriptions": {}}
    scanner.task = None
    with patch(
        "download.src.subscriptions.get_channels", return_value=[{}]
    ), patch.object(scanner, "_process_channel_urls", return_value=[]), patch(
        "download.src.subscriptions.PendingList"
    ) as pending, patch(
        "download.src.rolling_window.reconcile_windows"
    ) as reconcile:
        pending.return_value.parse_url_list.return_value = 0
        assert scanner.find_missing() == 0
        reconcile.assert_called_once_with(scanner.config, None)


@pytest.mark.django_db
def test_migration_drops_null_overrides_without_setting_a_window():
    from channel.models import Channel
    from django.apps import apps

    migration = importlib.import_module(
        "channel.migrations.0009_drop_null_overrides"
    )
    Channel.objects.create(
        id="null", name="n", overrides={"rolling_window_size": None}
    )
    Channel.objects.create(
        id="mixed",
        name="m",
        overrides={"rolling_window_size": None, "download_format": "best"},
    )
    Channel.objects.create(
        id="set", name="s", overrides={"rolling_window_size": 30}
    )
    migration.drop_nulls(apps, None)
    migration.drop_nulls(apps, None)  # repeat-safe
    stored = dict(Channel.objects.values_list("pk", "overrides"))
    assert stored == {
        "null": {},
        "mixed": {"download_format": "best"},
        "set": {"rolling_window_size": 30},
    }
