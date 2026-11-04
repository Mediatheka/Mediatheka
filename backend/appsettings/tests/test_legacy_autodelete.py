"""Stored `autodelete_days` from before watched-age deletion was removed."""

import importlib

import pytest
from appsettings.models import ApplicationSettings
from appsettings.src.config import AppConfig
from channel.models import Channel
from channel.src.index import YoutubeChannel
from django.apps import apps
from rest_framework.test import APIClient
from user.models import Account

pytestmark = pytest.mark.django_db


def legacy_sections():
    sections = {
        part: dict(values)
        for part, values in AppConfig.CONFIG_DEFAULTS.items()
    }
    sections["downloads"]["autodelete_days"] = 30
    return sections


def admin_client():
    client = APIClient()
    client.force_login(Account.objects.create_superuser("boss", "pw"))
    return client


def test_old_stored_config_loads_serves_and_is_cleaned():
    ApplicationSettings.objects.update_or_create(
        pk=1, defaults={"sections": legacy_sections()}
    )
    assert AppConfig().config["downloads"]["autodelete_days"] == 30
    client = admin_client()
    response = client.get("/api/appsettings/config/")
    assert response.status_code == 200
    assert "autodelete_days" not in response.data["downloads"]
    # partial updates keep working beside the stale key
    response = client.post(
        "/api/appsettings/config/",
        {"downloads": {"limit_speed": 5}},
        format="json",
    )
    assert response.status_code == 200
    assert AppConfig().clear_old_keys() == ["downloads.autodelete_days"]
    assert "autodelete_days" not in AppConfig().config["downloads"]
    assert AppConfig().config["downloads"]["limit_speed"] == 5


def test_setting_is_no_longer_accepted():
    response = admin_client().post(
        "/api/appsettings/config/",
        {"downloads": {"autodelete_days": 3}},
        format="json",
    )
    assert response.status_code == 400


def test_settings_migration_drops_key_and_keeps_rest():
    migration = importlib.import_module(
        "appsettings.migrations.0002_drop_autodelete_days"
    )
    ApplicationSettings.objects.update_or_create(
        pk=1, defaults={"sections": legacy_sections()}
    )
    migration.drop_key(apps, None)
    migration.drop_key(apps, None)  # repeat-safe
    expected = AppConfig.CONFIG_DEFAULTS
    assert ApplicationSettings.objects.get(pk=1).sections == expected


def test_old_channel_overrides_load_and_lose_the_key():
    channel = Channel.objects.create(
        id="UC" + "a" * 22,
        name="Old",
        overrides={"autodelete_days": 7, "download_format": "best"},
    )
    client = admin_client()
    assert client.get(f"/api/channel/{channel.pk}/").status_code == 200
    handler = object.__new__(YoutubeChannel)
    handler.json_data = {"channel_overwrites": dict(channel.overrides)}
    handler.set_overwrites({"rolling_window_size": 3})
    assert handler.get_overwrites() == {
        "download_format": "best",
        "rolling_window_size": 3,
    }
    response = client.post(
        f"/api/channel/{channel.pk}/",
        {"channel_overwrites": {"autodelete_days": 3}},
        format="json",
    )
    assert response.status_code == 400


def test_channel_migration_drops_key_and_keeps_rest():
    migration = importlib.import_module(
        "channel.migrations.0007_drop_autodelete_override"
    )
    old = Channel.objects.create(
        id="UC" + "b" * 22,
        name="Old",
        overrides={"autodelete_days": None, "rolling_window_size": 5},
    )
    keep = Channel.objects.create(id="UC" + "c" * 22, name="Keep")
    migration.drop_key(apps, None)
    migration.drop_key(apps, None)
    assert Channel.objects.get(pk=old.pk).overrides == {
        "rolling_window_size": 5
    }
    assert Channel.objects.get(pk=keep.pk).overrides == {}
