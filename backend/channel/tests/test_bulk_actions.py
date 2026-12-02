"""Follow all and Subscribe all after an import."""

import pytest
from appsettings.src.config import AppConfig
from channel.models import Channel, ChannelFollow
from download.src.subscriptions import SubscriptionHandler
from procrastinate.contrib.django.models import ProcrastinateJob
from rest_framework.test import APIClient
from user.models import Account
from video.models import Video

pytestmark = pytest.mark.django_db

FOLLOW = "/api/channel/follow-all/"
SUBSCRIBE = "/api/channel/subscribe-all/"


def channel_id(letter):
    return "UC" + letter * 22


def client_for(user):
    client = APIClient()
    client.force_login(user)
    return client


@pytest.fixture
def alice():
    return Account.objects.create_user("alice", "pw")


@pytest.fixture
def admin():
    return Account.objects.create_superuser("boss", "pw")


@pytest.fixture
def library():
    """Imported, already subscribed, gone, and unsubscribed with a window."""
    for letter, fields in {
        "a": {},
        "b": {"subscribed": True},
        "c": {"active": False},
        "d": {"overrides": {"rolling_window_size": 5}},
    }.items():
        channel = Channel.objects.create(id=channel_id(letter), **fields)
        Video.objects.create(
            id=letter * 11, channel=channel, metadata={"streams": []}
        )


def jobs():
    return list(ProcrastinateJob.objects.all())


def test_follow_all_fills_only_the_callers_library(library, alice, admin):
    ChannelFollow.objects.create(account=alice, channel_id=channel_id("a"))
    client = client_for(alice)
    assert len(client.get("/api/video/").data["data"]) == 1
    assert client.get(FOLLOW).data == {"count": 3}
    assert client.post(FOLLOW).data == {"count": 3}
    assert client.get(FOLLOW).data == {"count": 0}
    assert client.post(FOLLOW).data == {"count": 0}
    assert len(client.get("/api/video/").data["data"]) == 4
    assert not ChannelFollow.objects.filter(account=admin).exists()
    assert Channel.objects.filter(subscribed=True).count() == 1
    assert not jobs()


def test_subscribe_all_queues_every_available_channel_once(library, admin):
    client = client_for(admin)
    expected = {"count": 2, "with_window": 1, "default_preset": "keep_latest"}
    assert client.get(SUBSCRIBE).data == expected
    assert not jobs()
    assert client.post(SUBSCRIBE).data == expected
    (job,) = jobs()
    assert job.args["task_name"] == "subscribe_to"
    assert job.args["args"] == [f"{channel_id('a')} {channel_id('d')}"]
    assert job.args["kwargs"] == {
        "expected_type": "channel",
        "account_id": admin.pk,
    }


def test_subscribe_all_takes_no_preset(library, admin):
    body = {"preset": "keep_latest", "keep_latest": 1}
    client_for(admin).post(SUBSCRIBE, body, format="json")
    (job,) = jobs()
    assert "preset" not in job.args["kwargs"]


def test_subscribe_all_task_keeps_videos_and_follows(library, admin):
    ids = [channel_id("a"), channel_id("d")]
    SubscriptionHandler(" ".join(ids), account_id=admin.pk).subscribe(
        expected_type="channel"
    )
    subscribed = Channel.objects.filter(pk__in=ids, subscribed=True)
    assert dict(subscribed.values_list("pk", "overrides")) == {
        channel_id("a"): {},
        channel_id("d"): {"rolling_window_size": 5},
    }
    follows = ChannelFollow.objects.filter(account=admin)
    assert set(follows.values_list("channel_id", flat=True)) == set(ids)
    assert not jobs()


def test_subscribe_all_reports_archive_all_and_empty_library(admin):
    AppConfig().update_config(
        {"subscriptions": {"default_preset": "archive_all"}}
    )
    client = client_for(admin)
    expected = {"count": 0, "with_window": 0, "default_preset": "archive_all"}
    assert client.get(SUBSCRIBE).data == expected
    assert client.post(SUBSCRIBE).data == expected
    assert not jobs()


def test_subscribe_all_is_admin_only(library, alice):
    client = client_for(alice)
    assert client.get(SUBSCRIBE).status_code == 403
    assert client.post(SUBSCRIBE).status_code == 403
    assert not jobs()
    for url in (FOLLOW, SUBSCRIBE):
        assert APIClient().get(url).status_code in (401, 403)
