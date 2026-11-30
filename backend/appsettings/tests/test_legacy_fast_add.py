"""Stored `extract_flat` from before Fast add left the settings."""

import pytest
from appsettings.models import ApplicationSettings
from appsettings.src.config import AppConfig
from rest_framework.test import APIClient
from user.models import Account

pytestmark = pytest.mark.django_db


def admin_client():
    client = APIClient()
    client.force_login(Account.objects.create_superuser("boss", "pw"))
    return client


def test_stored_value_is_ignored_and_cleaned():
    sections = {
        part: dict(values)
        for part, values in AppConfig.CONFIG_DEFAULTS.items()
    }
    sections["subscriptions"]["extract_flat"] = True
    ApplicationSettings.objects.update_or_create(
        pk=1, defaults={"sections": sections}
    )
    response = admin_client().get("/api/appsettings/config/")
    assert response.status_code == 200
    assert "extract_flat" not in response.data["subscriptions"]
    assert AppConfig().clear_old_keys() == ["subscriptions.extract_flat"]


def test_setting_is_no_longer_accepted():
    response = admin_client().post(
        "/api/appsettings/config/",
        {"subscriptions": {"extract_flat": True}},
        format="json",
    )
    assert response.status_code == 400
