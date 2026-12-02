"""Podcast detection through subscription, indexing, and API entry points."""

import pytest
from appsettings.models import ApplicationSettings
from appsettings.src.config import AppConfig
from channel.models import Channel
from common.src.domain import save_channel, save_video
from django.db import connections
from download.src.subscriptions import ChannelSubscription
from download.src.yt_dlp_base import YtWrap
from procrastinate.contrib.django import app
from rest_framework.test import APIClient
from task.models import JobState
from task.src.task_manager import TaskCommand
from user.models import Account
from video.models import Video

pytestmark = pytest.mark.django_db

CONFIG = "/api/appsettings/config/"
CHANNEL_ID = "UC" + "a" * 22
TAB = f"https://www.youtube.com/channel/{CHANNEL_ID}/podcasts"
PLAYLIST = "https://www.youtube.com/playlist?list=PLfirst"


@pytest.fixture
def library(monkeypatch):
    channel = Channel.objects.create(
        pk=CHANNEL_ID, subscribed=True, metadata={"channel_tabs": ["videos"]}
    )
    episodes = {
        kind: Video.objects.create(
            pk=kind,
            channel=channel,
            video_type=kind,
            metadata={"streams": [], "category": []},
        )
        for kind in ("videos", "streams", "shorts")
    }
    calls = []
    responses = {
        TAB: ({"entries": [{"id": "PLfirst", "title": "Podcast"}]}, None),
        PLAYLIST: (
            {"entries": [{"id": pk} for pk in [*episodes, "new-video"]]},
            None,
        ),
        f"https://www.youtube.com/channel/{CHANNEL_ID}/videos": (
            {"entries": []},
            None,
        ),
    }

    def extract(self, url):
        calls.append(url)
        response = responses[url]
        return response() if callable(response) else response

    monkeypatch.setattr(YtWrap, "extract", extract)
    AppConfig().update_config({"downloads": {"sleep_interval": 0}})
    return channel, calls, responses


@pytest.fixture
def client():
    client = APIClient()
    client.force_authenticate(Account.objects.create_superuser("boss", "pw"))
    return client


def enable_detection():
    AppConfig().update_config({"subscriptions": {"podcast_detection": True}})


@pytest.mark.parametrize("scan", ["find_due", "find_missing"])
def test_subscription_check_and_later_video_indexing(library, scan):
    channel, calls, _ = library
    enable_detection()
    assert getattr(ChannelSubscription(), scan)() == 0
    assert [url for url in calls if url in {TAB, PLAYLIST}] == [TAB, PLAYLIST]
    channel.refresh_from_db()
    podcasts = channel.metadata["podcasts"]
    assert isinstance(podcasts["checked_at"], int)
    assert podcasts["playlists"] == [
        {
            "id": "PLfirst",
            "title": "Podcast",
            "video_ids": ["videos", "streams", "shorts", "new-video"],
        }
    ]
    assert Video.objects.filter(channel=channel, podcast=True).count() == 3

    assert (
        save_channel({"channel_id": channel.pk}).metadata["podcasts"]
        == podcasts
    )
    video = save_video(
        {
            "channel": {"channel_id": channel.pk},
            "youtube_id": "new-video",
            "vid_type": "shorts",
        }
    )
    assert video.podcast is True
    assert video.video_type == "shorts"


def test_failed_playlist_keeps_marks_and_missing_tab_clears_them(
    library, caplog
):
    channel, _, responses = library
    enable_detection()
    ChannelSubscription().find_missing()
    channel.refresh_from_db()
    previous = channel.metadata["podcasts"]
    responses[PLAYLIST] = (None, "HTTP error 429 private-diagnostic-value")
    ChannelSubscription().find_missing()
    channel.refresh_from_db()
    assert channel.metadata["podcasts"] == previous
    assert Video.objects.filter(channel=channel, podcast=True).count() == 3
    assert "rate_limit" in caplog.text
    assert "private-diagnostic-value" not in caplog.text

    responses[TAB] = (None, "ERROR: This channel does not have a podcasts tab")
    ChannelSubscription().find_missing()
    channel.refresh_from_db()
    assert channel.metadata["podcasts"]["playlists"] == []
    assert not Video.objects.filter(channel=channel, podcast=True).exists()


def test_missing_setting_defaults_off_and_only_enabling_enqueues(
    client, library
):
    _, calls, _ = library
    config = AppConfig().config
    config["subscriptions"].pop("podcast_detection", None)
    ApplicationSettings.objects.filter(pk=1).update(sections=config)
    assert (
        client.get(CONFIG).data["subscriptions"]["podcast_detection"] is False
    )
    ChannelSubscription().find_missing()
    assert TAB not in calls
    for enabled in (True, True, False):
        response = client.post(
            CONFIG,
            {"subscriptions": {"podcast_detection": enabled}},
            format="json",
        )
        assert response.status_code == 200
        assert response.data["subscriptions"]["podcast_detection"] is enabled
    assert (
        JobState.objects.filter(
            name="refresh_podcasts", status="PENDING"
        ).count()
        == 1
    )
    assert TAB not in calls


@pytest.mark.django_db(transaction=True)
@pytest.mark.parametrize("stop", [False, True])
def test_enable_runs_worker_for_subscribed_channels(client, library, stop):
    channel, calls, responses = library
    Channel.objects.create(pk="unsubscribed")
    response = client.post(
        CONFIG, {"subscriptions": {"podcast_detection": True}}, format="json"
    )
    assert response.status_code == 200
    task = JobState.objects.get(name="refresh_podcasts")
    if stop:
        # Simulate a Stop request while the first network call is in flight.
        original = responses[TAB]

        def stop_after_tab():
            TaskCommand().stop(task.task_id)
            return original

        responses[TAB] = stop_after_tab

    settings = connections.databases["default"]
    previous = settings["CONN_MAX_AGE"]
    settings["CONN_MAX_AGE"] = 0
    try:
        with app.replace_connector(app.connector.get_worker_connector()):
            app.run_worker(wait=False, queues=["default"])
    finally:
        settings["CONN_MAX_AGE"] = previous

    task.refresh_from_db()
    assert task.status == ("REVOKED" if stop else "SUCCESS")
    assert calls == ([TAB] if stop else [TAB, PLAYLIST])
    assert Video.objects.filter(channel=channel, podcast=True).count() == (
        0 if stop else 3
    )


def test_list_type_and_channel_tabs_respect_setting(client, library):
    channel, _, _ = library
    nav_url = f"/api/channel/{channel.pk}/nav/"

    def listed(kind=None):
        params = {"channel": channel.pk}
        if kind:
            params["type"] = kind
        return client.get("/api/video/", params)

    enable_detection()
    ChannelSubscription().find_missing()
    nav = client.get(nav_url).data
    assert nav["has_podcasts"] is True
    for kind in ("videos", "streams", "shorts"):
        assert nav[f"has_{kind}"] is False
        assert listed(kind).data["data"] == []
    assert {row["vid_type"] for row in listed("podcasts").data["data"]} == {
        "videos",
        "streams",
        "shorts",
    }
    assert len(listed().data["data"]) == 3

    AppConfig().update_config({"subscriptions": {"podcast_detection": False}})
    nav = client.get(nav_url).data
    assert nav["has_podcasts"] is False
    for kind in ("videos", "streams", "shorts"):
        assert nav[f"has_{kind}"] is True
        assert [row["youtube_id"] for row in listed(kind).data["data"]] == [
            kind
        ]
    assert (
        listed("podcasts").status_code == listed("unknown").status_code == 400
    )


def test_saving_another_subscription_setting_keeps_detection(client):
    enable_detection()
    response = client.post(
        CONFIG, {"subscriptions": {"auto_start": True}}, format="json"
    )
    assert response.status_code == 200
    assert response.data["subscriptions"]["podcast_detection"] is True
    assert AppConfig().config["subscriptions"]["podcast_detection"] is True
