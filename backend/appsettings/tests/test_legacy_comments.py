"""Stored `comment_max`/`comment_sort` from before comments were removed."""

import importlib

import pytest
from appsettings.models import ApplicationSettings
from appsettings.src.config import AppConfig
from django.apps import apps
from rest_framework.test import APIClient
from user.models import Account

pytestmark = pytest.mark.django_db

STALE = {"comment_max": "100", "comment_sort": "new"}


def legacy_sections():
    sections = {
        part: dict(values)
        for part, values in AppConfig.CONFIG_DEFAULTS.items()
    }
    sections["downloads"].update(STALE)
    return sections


def admin_client():
    client = APIClient()
    client.force_login(Account.objects.create_superuser("boss", "pw"))
    return client


def test_old_stored_config_loads_serves_and_is_cleaned():
    ApplicationSettings.objects.update_or_create(
        pk=1, defaults={"sections": legacy_sections()}
    )
    client = admin_client()
    response = client.get("/api/appsettings/config/")
    assert response.status_code == 200
    assert not set(STALE) & set(response.data["downloads"])
    response = client.post(
        "/api/appsettings/config/",
        {"downloads": {"limit_speed": 5}},
        format="json",
    )
    assert response.status_code == 200
    assert sorted(AppConfig().clear_old_keys()) == [
        "downloads.comment_max",
        "downloads.comment_sort",
    ]
    assert AppConfig().config["downloads"]["limit_speed"] == 5


def test_setting_is_no_longer_accepted():
    response = admin_client().post(
        "/api/appsettings/config/",
        {"downloads": {"comment_max": "5"}},
        format="json",
    )
    assert response.status_code == 400


def test_settings_migration_drops_keys_and_keeps_rest():
    migration = importlib.import_module(
        "appsettings.migrations.0003_drop_comment_settings"
    )
    ApplicationSettings.objects.update_or_create(
        pk=1, defaults={"sections": legacy_sections()}
    )
    migration.drop_keys(apps, None)
    migration.drop_keys(apps, None)  # repeat-safe
    expected = AppConfig.CONFIG_DEFAULTS
    assert ApplicationSettings.objects.get(pk=1).sections == expected
