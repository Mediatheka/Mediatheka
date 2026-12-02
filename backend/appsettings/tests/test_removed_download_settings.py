"""Retired download settings are ignored and cleaned up."""

from unittest.mock import Mock

import pytest
from appsettings.models import ApplicationSettings
from appsettings.src.config import AppConfig
from rest_framework.test import APIClient
from user.models import Account
from video.src.index import YoutubeVideo

pytestmark = pytest.mark.django_db

STALE = {
    "extractor_lang": "de, fr",
    "integrate_ryd": True,
    "add_metadata": "simple",
}


def test_stored_download_settings_are_ignored_and_can_be_cleaned(monkeypatch):
    config = AppConfig()
    config.update_config({"downloads": {**STALE, "limit_speed": 5}})

    wrap = Mock()
    wrap.return_value.extract.return_value = ({}, None)
    monkeypatch.setattr("common.src.index_generic.YtWrap", wrap)
    YoutubeVideo("abcdefghijk").get_from_youtube()
    assert wrap.call_args.args[0] == YoutubeVideo.yt_obs

    client = APIClient()
    client.force_authenticate(Account.objects.create_superuser("boss", "pw"))
    response = client.get("/api/appsettings/config/")
    assert response.status_code == 200
    assert STALE.keys().isdisjoint(response.data["downloads"])
    for key, value in STALE.items():
        response = client.post(
            "/api/appsettings/config/",
            {"downloads": {key: value}},
            format="json",
        )
        assert response.status_code == 400
        assert key in response.data["downloads"]["error"]

    assert set(config.clear_old_keys()) == {
        "downloads.add_metadata",
        "downloads.extractor_lang",
        "downloads.integrate_ryd",
    }
    stored = ApplicationSettings.objects.get(pk=1).sections["downloads"]
    assert STALE.keys().isdisjoint(stored)
    assert stored["limit_speed"] == 5
