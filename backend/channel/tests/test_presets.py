"""Channel presets: Archive all, Keep latest N, Custom."""

import threading

import pytest
from appsettings.src.config import AppConfig
from channel.models import Channel, ChannelFollow, ChannelRequest
from channel.src import presets
from channel.src.index import YoutubeChannel
from channel.src.presets import derive_preset
from channel.src.request import fulfil_requests
from django.db import connection
from download.src.subscriptions import SubscriptionHandler
from procrastinate.contrib.django.models import ProcrastinateJob
from rest_framework.test import APIClient
from task.models import JobState
from user.models import Account

pytestmark = pytest.mark.django_db

CH = "UC" + "a" * 22
REQ = "/api/channel/request/"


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
def admin2():
    return Account.objects.create_superuser("boss2", "pw")


@pytest.fixture
def fake_youtube(monkeypatch):
    """Network boundary only: create the row `change_subscribe` would save."""

    def change_subscribe(self, new_subscribe_state):
        Channel.objects.update_or_create(
            id=self.youtube_id,
            defaults={"name": "New", "subscribed": new_subscribe_state},
        )

    monkeypatch.setattr(YoutubeChannel, "change_subscribe", change_subscribe)
    monkeypatch.setattr(
        YoutubeChannel,
        "__init__",
        lambda self, i, task=False: setattr(self, "youtube_id", i),
    )


def queued_extracts():
    """argument of every queued extract_download job"""
    return [
        job.args
        for job in ProcrastinateJob.objects.all()
        if job.args["task_name"] == "extract_download"
    ]


def window():
    return Channel.objects.get(pk=CH).overrides.get("rolling_window_size")


def test_derive_preset_from_stored_overrides():
    assert derive_preset({}) == ("archive_all", None)
    assert derive_preset({"rolling_window_size": 5}) == ("keep_latest", 5)
    assert derive_preset({"download_format": "x"})[0] == "custom"
    assert (
        derive_preset({"rolling_window_size": 5, "index_playlists": True})[0]
        == "custom"
    )


def test_default_config_is_keep_latest_30():
    subs = AppConfig().config["subscriptions"]
    assert (subs["default_preset"], subs["default_keep_latest"]) == (
        "keep_latest",
        30,
    )


def test_keep_latest_sets_the_window(fake_youtube):
    SubscriptionHandler(CH, preset="keep_latest", keep_latest=7).subscribe(
        expected_type="channel"
    )
    assert window() == 7
    assert not queued_extracts()


def test_archive_all_clears_window_and_queues_only_regular_videos(
    fake_youtube,
):
    Channel.objects.create(id=CH, overrides={"rolling_window_size": 9})
    SubscriptionHandler(CH, preset="archive_all").subscribe(
        expected_type="channel"
    )
    assert window() is None
    ((entries,),) = [i["args"] for i in queued_extracts()]
    assert entries == [
        {"type": "channel", "url": CH, "vid_type": "videos", "limit": None}
    ]


def test_archive_all_respects_auto_start_and_flat(fake_youtube):
    AppConfig().update_config(
        {"subscriptions": {"auto_start": True, "extract_flat": True}}
    )
    SubscriptionHandler(CH, preset="archive_all").subscribe(
        expected_type="channel"
    )
    (job,) = queued_extracts()
    assert job["kwargs"] == {"auto_start": True, "flat": True}


def test_custom_preset_changes_nothing(fake_youtube):
    Channel.objects.create(id=CH, overrides={"download_format": "x"})
    SubscriptionHandler(CH, preset="custom").subscribe(expected_type="channel")
    assert Channel.objects.get(pk=CH).overrides == {"download_format": "x"}
    assert not queued_extracts()


def test_subscribe_without_preset_applies_global_default(fake_youtube):
    SubscriptionHandler(CH).subscribe(expected_type="channel")
    assert window() == 30
    AppConfig().update_config(
        {
            "subscriptions": {
                "default_preset": "keep_latest",
                "default_keep_latest": 12,
            }
        }
    )
    other = "UC" + "c" * 22
    SubscriptionHandler(other).subscribe(expected_type="channel")
    assert Channel.objects.get(pk=other).overrides["rolling_window_size"] == 12


def test_default_archive_all_queues_on_subscribe(fake_youtube):
    AppConfig().update_config(
        {"subscriptions": {"default_preset": "archive_all"}}
    )
    SubscriptionHandler(CH).subscribe(expected_type="channel")
    assert window() is None
    assert len(queued_extracts()) == 1


def test_default_never_opens_a_window_over_existing_videos(fake_youtube):
    from video.models import Video

    Channel.objects.create(id=CH, subscribed=False)
    Video.objects.create(id="v" * 11, channel_id=CH, title="t")
    SubscriptionHandler(CH).subscribe(expected_type="channel")
    assert window() is None


def test_resubscribe_keeps_configured_channel(fake_youtube):
    Channel.objects.create(
        id=CH, subscribed=False, overrides={"rolling_window_size": 3}
    )
    SubscriptionHandler(CH).subscribe(expected_type="channel")
    assert window() == 3


def test_default_preset_validation_on_settings(admin):
    client = client_for(admin)
    url = "/api/appsettings/config/"
    for bad in (
        {"default_preset": "nope"},
        {"default_keep_latest": 0},
        {"default_keep_latest": "5"},
        {"default_keep_latest": True},
    ):
        response = client.post(url, {"subscriptions": bad}, format="json")
        assert response.status_code == 400, bad
    ok = client.post(
        url,
        {"subscriptions": {"default_preset": "archive_all"}},
        format="json",
    )
    assert ok.status_code == 200
    assert (
        AppConfig().config["subscriptions"]["default_preset"] == "archive_all"
    )


@pytest.mark.parametrize(
    "payload",
    [
        {"preset": "bogus"},
        {"preset": "archive_all", "keep_latest": 5},
        {"preset": "keep_latest", "keep_latest": 0},
        {"preset": "keep_latest", "keep_latest": "5"},
        {"preset": "keep_latest", "keep_latest": 1.5},
        {"preset": "keep_latest", "keep_latest": True},
        {"keep_latest": 5},
    ],
)
def test_invalid_preset_is_rejected_everywhere(alice, admin, payload):
    client_for(alice).post(REQ, {"url": CH}, format="json")
    item = ChannelRequest.objects.get()
    Channel.objects.create(id="UC" + "z" * 22, name="Z")
    client = client_for(admin)
    assert (
        client.post(
            f"{REQ}{item.pk}/approve/", payload, format="json"
        ).status_code
        == 400
    )
    assert (
        client.post(
            "/api/channel/",
            {
                "data": [{"channel_id": CH, "channel_subscribed": True}],
                **payload,
            },
            format="json",
        ).status_code
        == 400
    )
    assert (
        client.post(
            f"/api/channel/{'UC' + 'z' * 22}/",
            {"channel_subscribed": True, **payload},
            format="json",
        ).status_code
        == 400
    )
    item.refresh_from_db()
    assert item.status == "pending"
    assert not JobState.objects.filter(name="subscribe_to").exists()


def test_approve_stores_preset_and_applies_it_after_indexing(
    alice, admin, fake_youtube
):
    client_for(alice).post(REQ, {"url": CH}, format="json")
    item = ChannelRequest.objects.get()
    response = client_for(admin).post(
        f"{REQ}{item.pk}/approve/",
        {"preset": "keep_latest", "keep_latest": 11},
        format="json",
    )
    assert response.status_code == 200
    item.refresh_from_db()
    assert (item.preset, item.preset_size) == ("keep_latest", 11)
    # the queued task carries no preset: it comes from the request
    assert not Channel.objects.filter(pk=CH).exists()
    SubscriptionHandler(CH).subscribe(expected_type="channel")
    assert window() == 11
    assert ChannelFollow.objects.filter(account=alice, channel_id=CH).exists()


def test_approve_archive_all_queues_after_indexing(alice, admin, fake_youtube):
    client_for(alice).post(REQ, {"url": CH}, format="json")
    item = ChannelRequest.objects.get()
    client_for(admin).post(
        f"{REQ}{item.pk}/approve/", {"preset": "archive_all"}, format="json"
    )
    assert not queued_extracts()
    SubscriptionHandler(CH).subscribe(expected_type="channel")
    assert window() is None
    assert len(queued_extracts()) == 1
    # a later resubscribe does not queue again
    SubscriptionHandler(CH).subscribe(expected_type="channel")
    assert len(queued_extracts()) == 1


def test_approve_custom_leaves_overrides_empty(alice, admin, fake_youtube):
    client_for(alice).post(REQ, {"url": CH}, format="json")
    item = ChannelRequest.objects.get()
    client_for(admin).post(
        f"{REQ}{item.pk}/approve/", {"preset": "custom"}, format="json"
    )
    SubscriptionHandler(CH).subscribe(expected_type="channel")
    assert Channel.objects.get(pk=CH).overrides == {}
    assert not queued_extracts()


def test_approve_without_preset_uses_global_default(
    alice, admin, fake_youtube
):
    client_for(alice).post(REQ, {"url": CH}, format="json")
    item = ChannelRequest.objects.get()
    client_for(admin).post(f"{REQ}{item.pk}/approve/", {}, format="json")
    SubscriptionHandler(CH).subscribe(expected_type="channel")
    assert window() == 30


def test_approve_already_indexed_channel_applies_preset_now(alice, admin):
    client_for(alice).post(REQ, {"url": CH}, format="json")
    Channel.objects.create(id=CH, name="Late")
    item = ChannelRequest.objects.get()
    client_for(admin).post(
        f"{REQ}{item.pk}/approve/",
        {"preset": "keep_latest", "keep_latest": 4},
        format="json",
    )
    assert window() == 4


def approved_archive_all(alice, admin):
    Channel.objects.create(id=CH, name="Late")
    item = ChannelRequest.objects.create(
        channel_id=CH,
        url="https://www.youtube.com/channel/" + CH,
        requested_by=alice,
        status=ChannelRequest.APPROVED,
        preset="archive_all",
        decided_by=admin,
    )
    item.requesters.add(alice)
    return item


def test_fulfil_twice_applies_the_preset_once(alice, admin):
    approved_archive_all(alice, admin)
    assert fulfil_requests(CH) is True
    presets.set_window(CH, 7)  # admin changes the window afterwards
    assert fulfil_requests(CH) is True
    assert len(queued_extracts()) == 1
    assert window() == 7
    assert (
        ChannelFollow.objects.filter(account=alice, channel_id=CH).count() == 1
    )


@pytest.mark.django_db(transaction=True)
def test_overlapping_fulfil_applies_the_preset_once(alice, admin, monkeypatch):
    approved_archive_all(alice, admin)
    inside, release = threading.Event(), threading.Event()
    real_queue = presets.queue_all_videos

    def slow_queue(*args):
        inside.set()
        release.wait(10)
        real_queue(*args)

    monkeypatch.setattr(presets, "queue_all_videos", slow_queue)
    results = []

    def run():
        try:
            results.append(fulfil_requests(CH))
        finally:
            connection.close()

    first = threading.Thread(target=run)
    second = threading.Thread(target=run)
    first.start()
    assert inside.wait(10)
    second.start()  # blocks on the row lock held by the first
    second.join(0.5)
    assert second.is_alive()
    release.set()
    first.join(10)
    second.join(10)
    assert results == [True, True]
    assert len(queued_extracts()) == 1


def test_reject_ignores_preset(alice, admin):
    client_for(alice).post(REQ, {"url": CH}, format="json")
    item = ChannelRequest.objects.get()
    client_for(admin).post(
        f"{REQ}{item.pk}/reject/", {"preset": "archive_all"}, format="json"
    )
    item.refresh_from_db()
    assert item.status == "rejected" and item.preset is None


def test_admin_subscribe_endpoints_pass_the_preset(admin):
    client = client_for(admin)
    client.post(
        "/api/channel/",
        {
            "data": [{"channel_id": CH, "channel_subscribed": True}],
            "preset": "keep_latest",
            "keep_latest": 8,
        },
        format="json",
    )
    (job,) = ProcrastinateJob.objects.filter(args__task_name="subscribe_to")
    assert job.args["kwargs"] == {
        "expected_type": "channel",
        "preset": "keep_latest",
        "keep_latest": 8,
        # the subscribing admin follows what it subscribes (#26)
        "account_id": admin.pk,
    }


def test_single_channel_subscribe_applies_preset_and_default(
    admin, monkeypatch
):
    other = "UC" + "d" * 22
    for channel_id in (CH, other):
        Channel.objects.create(id=channel_id, name="N")
    monkeypatch.setattr(
        YoutubeChannel,
        "change_subscribe",
        lambda self, new_subscribe_state: None,
    )
    monkeypatch.setattr(
        YoutubeChannel,
        "__init__",
        lambda self, i, task=False: setattr(self, "youtube_id", i),
    )
    client = client_for(admin)
    response = client.post(
        f"/api/channel/{CH}/",
        {
            "channel_subscribed": True,
            "preset": "keep_latest",
            "keep_latest": 6,
        },
        format="json",
    )
    assert response.status_code == 200
    assert window() == 6
    client.post(
        f"/api/channel/{other}/", {"channel_subscribed": True}, format="json"
    )
    assert Channel.objects.get(pk=other).overrides["rolling_window_size"] == 30
    # preset alone configures without changing the subscription
    client.post(
        f"/api/channel/{CH}/", {"preset": "archive_all"}, format="json"
    )
    assert window() is None
    assert len(queued_extracts()) == 1


def test_non_admin_cannot_subscribe_approve_or_set_preset(alice):
    Channel.objects.create(id=CH, name="N")
    client_for(alice).post(REQ, {"url": "UC" + "e" * 22}, format="json")
    item = ChannelRequest.objects.get()
    client = client_for(alice)
    body = {"preset": "archive_all"}
    assert (
        client.post(
            f"{REQ}{item.pk}/approve/", body, format="json"
        ).status_code
        == 403
    )
    assert (
        client.post(
            "/api/channel/",
            {"data": [{"channel_id": CH, "channel_subscribed": True}], **body},
            format="json",
        ).status_code
        == 403
    )
    assert (
        client.post(
            f"/api/channel/{CH}/",
            {"channel_subscribed": True, **body},
            format="json",
        ).status_code
        == 403
    )
    assert (
        client.post(
            "/api/appsettings/config/",
            {"subscriptions": {"default_preset": "archive_all"}},
            format="json",
        ).status_code
        == 403
    )
    item.refresh_from_db()
    assert item.preset is None and item.status == "pending"
    assert not ProcrastinateJob.objects.exists()
    assert (
        AppConfig().config["subscriptions"]["default_preset"] == "keep_latest"
    )


def test_subscribe_is_global_follow_is_per_account(admin, admin2, monkeypatch):
    Channel.objects.create(id=CH, name="N")
    monkeypatch.setattr(
        YoutubeChannel,
        "change_subscribe",
        lambda self, new_subscribe_state: Channel.objects.filter(
            pk=self.youtube_id
        ).update(subscribed=new_subscribe_state),
    )
    monkeypatch.setattr(
        YoutubeChannel,
        "__init__",
        lambda self, i, task=False: setattr(self, "youtube_id", i),
    )
    first, second = client_for(admin), client_for(admin2)
    first.post(
        f"/api/channel/{CH}/", {"channel_subscribed": True}, format="json"
    )
    first.post(f"/api/channel/{CH}/follow/")
    # subscription is global, follow belongs to the first admin only
    assert Channel.objects.get(pk=CH).subscribed
    for client, followed in ((first, True), (second, False)):
        data = client.get(f"/api/channel/{CH}/").data
        assert data["channel_subscribed"] is True
        assert data["channel_followed"] is followed
    second.post(f"/api/channel/{CH}/follow/")
    first.delete(f"/api/channel/{CH}/follow/")
    assert Channel.objects.get(pk=CH).subscribed
    assert list(
        ChannelFollow.objects.filter(channel_id=CH).values_list(
            "account__name", flat=True
        )
    ) == ["boss2"]
