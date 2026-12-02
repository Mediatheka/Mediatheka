"""Offline contracts for the playback-only SponsorBlock lookup."""

from unittest.mock import Mock

import pytest
import requests
from appsettings.src.config import AppConfig
from channel.models import Channel
from common.src.domain import save_video, video_data
from django.core.cache import cache
from django.db import connection
from django.db.migrations.executor import MigrationExecutor
from rest_framework.test import APIClient
from user.models import Account
from video.models import Video

pytestmark = pytest.mark.django_db

VIDEO_ID = "abcdefghijk"
PATH = f"/api/video/{VIDEO_ID}/sponsorblock/"
SEGMENT = {"category": "sponsor", "segment": [10, 20], "locked": 0}


@pytest.fixture
def playback(monkeypatch):
    cache.clear()
    upstream = Mock(return_value=Mock(status_code=200))
    upstream.return_value.json.return_value = [SEGMENT]
    monkeypatch.setattr(requests, "get", upstream)
    channel = Channel.objects.create(id="channel")
    video = Video.objects.create(
        id=VIDEO_ID,
        channel=channel,
        metadata={"sponsorblock": {"legacy": True}},
    )
    config = AppConfig()
    config.update_config({"downloads": {"integrate_sponsorblock": True}})
    client = APIClient()
    client.force_authenticate(
        Account.objects.create_user("reader", "password")
    )
    yield client, video, upstream
    cache.clear()


def test_lookup_projects_safe_segments_and_caches(playback):
    client, video, upstream = playback
    upstream.return_value.json.return_value = [
        SEGMENT | {"actionType": "none", "UUID": "unneeded"},
        {
            "category": "intro",
            "segment": [1, 2],
            "actionType": "skip",
            "locked": 0,
        },
        {"category": "sponsor", "segment": [1e300, float("inf")]},
        {"category": "sponsor", "segment": [False, 4]},
        {"category": "sponsor", "segment": [4, 3]},
        {"category": "sponsor", "segment": ["0", 5]},
        {"category": [], "segment": [0, 5]},
        None,
    ]
    result = client.get(PATH)
    assert result.status_code == 200
    assert result.json() == {
        "has_unlocked": True,
        "segments": [
            {"actionType": "skip", "segment": [10, 20]},
            {"actionType": "none", "segment": [1, 2]},
        ],
    }
    assert client.get(PATH).json() == result.json()
    upstream.assert_called_once()
    assert upstream.call_args.kwargs["params"]["videoID"] == VIDEO_ID
    assert 0 < upstream.call_args.kwargs["timeout"] <= 3
    assert upstream.call_args.kwargs["allow_redirects"] is False
    video.refresh_from_db()
    assert video.metadata == {"sponsorblock": {"legacy": True}}


@pytest.mark.parametrize(
    ("globally_enabled", "override", "enabled"),
    [
        (True, {}, True),
        (False, {}, False),
        (False, True, True),
        (True, False, False),
        (True, None, True),
        (False, None, False),
    ],
)
def test_lookup_uses_current_settings_even_with_cache(
    playback, globally_enabled, override, enabled
):
    client, video, upstream = playback
    assert client.get(PATH).status_code == 200
    AppConfig().update_config(
        {"downloads": {"integrate_sponsorblock": globally_enabled}}
    )
    video.channel.overrides = (
        {} if override == {} else {"integrate_sponsorblock": override}
    )
    video.channel.save(update_fields=["overrides"])
    response = client.get(PATH)
    assert response.status_code == (200 if enabled else 204)
    upstream.assert_called_once()


@pytest.mark.parametrize(
    "failure",
    [
        "timeout",
        "connection",
        "invalid_json",
        "invalid_shape",
        "invalid_entries",
        "unavailable",
    ],
)
def test_failed_lookup_leaves_playback_without_segments_and_can_retry(
    playback, failure
):
    client, _, upstream = playback
    response = upstream.return_value
    if failure == "timeout":
        upstream.side_effect = requests.Timeout
    elif failure == "connection":
        upstream.side_effect = requests.ConnectionError
    elif failure == "invalid_json":
        response.json.side_effect = ValueError
    elif failure == "invalid_shape":
        response.json.return_value = {"segment": [10, 20]}
    elif failure == "invalid_entries":
        response.json.return_value = [None]
    else:
        response.status_code = 503
    assert client.get(PATH).status_code == 204
    upstream.side_effect = None
    response.json.side_effect = None
    response.json.return_value = [SEGMENT | {"locked": 1}]
    response.status_code = 200
    assert client.get(PATH).json()["has_unlocked"] is False
    assert upstream.call_count == 2


def test_upstream_not_found_is_cached_as_empty(playback):
    client, _, upstream = playback
    upstream.return_value.status_code = 404
    for _ in range(2):
        assert client.get(PATH).json() == {
            "has_unlocked": False,
            "segments": [],
        }
    upstream.assert_called_once()


def test_lookup_requires_authentication_and_an_archived_video(playback):
    client, _, upstream = playback
    assert APIClient().get(PATH).status_code == 403
    assert client.get("/api/video/unknown/sponsorblock/").status_code == 404
    upstream.assert_not_called()


def test_legacy_segments_are_excluded_from_video_reads_and_writes(playback):
    _, video, upstream = playback
    assert "sponsorblock" not in video_data(video)
    data = video_data(video) | {"sponsorblock": {"legacy": True}}
    assert "sponsorblock" not in save_video(data).metadata
    upstream.assert_not_called()


@pytest.mark.django_db(transaction=True)
def test_migration_removes_only_legacy_sponsorblock_metadata():
    executor = MigrationExecutor(connection)
    head = executor.loader.graph.leaf_nodes()
    before = [("video", "0009_remove_dislike_count_and_rating")]
    historical = executor.migrate(before).apps
    try:
        channel = historical.get_model("channel", "Channel").objects.create(
            id="channel", overrides={"integrate_sponsorblock": True}
        )
        historical.get_model("video", "Video").objects.create(
            id=VIDEO_ID,
            channel=channel,
            metadata={"sponsorblock": {"legacy": True}, "tags": ["preserved"]},
        )
        MigrationExecutor(connection).migrate(head)
        channel.refresh_from_db()
        assert channel.overrides == {"integrate_sponsorblock": True}
        assert Video.objects.get(pk=VIDEO_ID).metadata == {
            "tags": ["preserved"]
        }
    finally:
        MigrationExecutor(connection).migrate(head)
