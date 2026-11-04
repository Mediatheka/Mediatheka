"""Users request channels, admins approve them into the index."""

import pytest
from channel.models import Channel, ChannelFollow, ChannelRequest
from channel.src.index import YoutubeChannel
from channel.src.request import MAX_PENDING_PER_USER, parse_channel_input
from download.src.subscriptions import SubscriptionHandler
from rest_framework.test import APIClient
from task.models import JobState
from user.models import Account

pytestmark = pytest.mark.django_db

CH = "UC" + "a" * 22
CH2 = "UC" + "b" * 22
URL = "/api/channel/request/"


def client_for(user):
    client = APIClient()
    client.force_login(user)
    return client


@pytest.fixture
def alice():
    return Account.objects.create_user("alice", "pw")


@pytest.fixture
def bob():
    return Account.objects.create_user("bob", "pw")


@pytest.fixture
def admin():
    return Account.objects.create_superuser("boss", "pw")


@pytest.mark.parametrize(
    "raw,url,channel_id",
    [
        (CH, f"https://www.youtube.com/channel/{CH}", CH),
        (f"https://www.youtube.com/channel/{CH}/videos", None, CH),
        (f"youtube.com/channel/{CH}", None, CH),
        ("https://www.youtube.com/@Some.Handle", None, None),
        ("@Some.Handle", "https://www.youtube.com/@Some.Handle", None),
        ("https://m.youtube.com/@handle/shorts", None, None),
        ("https://www.youtube.com/c/SomeName", None, None),
        ("https://www.youtube.com/user/some_name", None, None),
    ],
)
def test_parse_accepts_channel_forms(raw, url, channel_id):
    parsed_url, parsed_id = parse_channel_input(raw)
    assert parsed_id == channel_id
    assert parsed_url.startswith("https://www.youtube.com/")
    if url:
        assert parsed_url == url


@pytest.mark.parametrize(
    "raw",
    [
        "",
        "   ",
        "dQw4w9WgXcQ",
        "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
        "https://youtu.be/dQw4w9WgXcQ",
        "https://www.youtube.com/playlist?list=PL" + "a" * 16,
        "https://www.youtube.com/channel/UCshort",
        "https://evil.example.com/channel/" + CH,
        "https://www.youtube.com.evil.example.com/@handle",
        "https://user:pw@www.youtube.com/@handle",
        "ftp://www.youtube.com/@handle",
        "javascript:alert(1)",
        "https://www.youtube.com/@handle/extra/path",
        "https://www.youtube.com/@ha",
        "@handle two",
        "https://www.youtube.com/@" + "a" * 400,
        "UC" + "a" * 23,
    ],
)
def test_parse_rejects_everything_else(raw):
    with pytest.raises(ValueError):
        parse_channel_input(raw)


def test_bad_address_is_400_and_stores_nothing(alice):
    for payload in (
        {"url": "https://example.com/@x"},
        {"url": "x" * 5000},
        {},
        {"url": CH, "extra": 1},
    ):
        response = client_for(alice).post(URL, payload, format="json")
        assert response.status_code == 400, payload
    assert not ChannelRequest.objects.exists()


def test_request_is_stored_pending(alice):
    response = client_for(alice).post(URL, {"url": CH}, format="json")
    assert response.status_code == 201
    assert response.data["result"] == "created"
    item = ChannelRequest.objects.get()
    assert (item.channel_id, item.status, item.requested_by) == (
        CH,
        "pending",
        alice,
    )
    assert list(item.requesters.all()) == [alice]


def test_already_indexed_channel_is_followed_not_requested(alice):
    Channel.objects.create(id=CH, name="Alpha")
    response = client_for(alice).post(URL, {"url": CH}, format="json")
    assert response.status_code == 200
    assert response.data["result"] == "indexed"
    assert response.data["channel_id"] == CH
    assert response.data["request"] is None
    assert not ChannelRequest.objects.exists()
    assert ChannelFollow.objects.filter(account=alice, channel_id=CH).exists()


def test_duplicates_merge_into_one_row(alice, bob):
    client_for(alice).post(URL, {"url": CH}, format="json")
    again = client_for(alice).post(URL, {"url": CH}, format="json")
    assert again.status_code == 200 and again.data["result"] == "merged"
    merged = client_for(bob).post(
        URL,
        {"url": f"https://www.youtube.com/channel/{CH}/videos"},
        format="json",
    )
    assert merged.data["result"] == "merged"
    item = ChannelRequest.objects.get()
    assert item.requested_by == alice
    assert set(item.requesters.all()) == {alice, bob}


def test_unresolved_handles_merge_case_insensitively(alice, bob):
    client_for(alice).post(URL, {"url": "@Handle"}, format="json")
    client_for(bob).post(
        URL, {"url": "https://youtube.com/@handle/videos"}, format="json"
    )
    item = ChannelRequest.objects.get()
    assert item.channel_id is None
    assert item.requesters.count() == 2


def test_per_user_pending_cap(alice, bob):
    client = client_for(alice)
    for i in range(MAX_PENDING_PER_USER):
        assert (
            client.post(
                URL, {"url": f"@handle{i:03}"}, format="json"
            ).status_code
            == 201
        )
    over = client.post(URL, {"url": "@onetoomany"}, format="json")
    assert over.status_code == 429
    assert ChannelRequest.objects.count() == MAX_PENDING_PER_USER
    # merging into an existing row counts too; repeating own request does not
    assert (
        client.post(URL, {"url": "@handle000"}, format="json").status_code
        == 200
    )
    # cap is per user
    assert (
        client_for(bob)
        .post(URL, {"url": "@onetoomany"}, format="json")
        .status_code
        == 201
    )


def test_decided_requests_free_the_cap(alice, admin):
    client = client_for(alice)
    for i in range(MAX_PENDING_PER_USER):
        client.post(URL, {"url": f"@handle{i:03}"}, format="json")
    first = ChannelRequest.objects.first()
    client_for(admin).post(f"{URL}{first.pk}/reject/", {}, format="json")
    assert (
        client.post(URL, {"url": "@onetoomany"}, format="json").status_code
        == 201
    )


def test_requester_sees_only_own_requests(alice, bob):
    client_for(alice).post(URL, {"url": CH}, format="json")
    client_for(bob).post(URL, {"url": CH2}, format="json")
    mine = client_for(alice).get(URL).data["data"]
    assert [i["channel_id"] for i in mine] == [CH]
    assert set(mine[0]) == {
        "id",
        "url",
        "channel_id",
        "status",
        "reason",
        "created_at",
        "decided_at",
    }
    assert [
        i["channel_id"] for i in client_for(bob).get(URL).data["data"]
    ] == [CH2]
    # merged requester sees the shared row
    client_for(bob).post(URL, {"url": CH}, format="json")
    assert len(client_for(bob).get(URL).data["data"]) == 2


def test_decision_and_pending_list_are_admin_only(alice, bob):
    client_for(alice).post(URL, {"url": CH}, format="json")
    item = ChannelRequest.objects.get()
    for client in (client_for(alice), client_for(bob)):
        assert client.get(f"{URL}pending/").status_code == 403
        for action in ("approve", "reject"):
            response = client.post(
                f"{URL}{item.pk}/{action}/", {}, format="json"
            )
            assert response.status_code == 403
    assert ChannelRequest.objects.get().status == "pending"
    assert APIClient().get(f"{URL}pending/").status_code in (401, 403)


def test_admin_lists_pending_only(alice, bob, admin):
    client_for(alice).post(URL, {"url": CH}, format="json")
    client_for(bob).post(URL, {"url": CH}, format="json")
    client_for(bob).post(URL, {"url": CH2}, format="json")
    done = ChannelRequest.objects.get(channel_id=CH2)
    client_for(admin).post(f"{URL}{done.pk}/reject/", {}, format="json")
    pending = client_for(admin).get(f"{URL}pending/").data["data"]
    assert [
        (i["channel_id"], i["requested_by"], i["requesters"]) for i in pending
    ] == [(CH, "alice", 2)]


def test_reject_records_reason_and_decider(alice, admin):
    client_for(alice).post(URL, {"url": CH}, format="json")
    item = ChannelRequest.objects.get()
    response = client_for(admin).post(
        f"{URL}{item.pk}/reject/", {"reason": "off topic"}, format="json"
    )
    assert response.status_code == 200
    item.refresh_from_db()
    assert (item.status, item.reason, item.decided_by) == (
        "rejected",
        "off topic",
        admin,
    )
    assert item.decided_at
    assert not JobState.objects.filter(name="subscribe_to").exists()
    assert not ChannelFollow.objects.exists()
    own = client_for(alice).get(URL).data["data"][0]
    assert (own["status"], own["reason"]) == ("rejected", "off topic")
    again = client_for(admin).post(
        f"{URL}{item.pk}/approve/", {}, format="json"
    )
    assert again.status_code == 409
    assert (
        client_for(admin)
        .post(f"{URL}999999/reject/", {}, format="json")
        .status_code
        == 404
    )
    long = client_for(admin).post(
        f"{URL}{item.pk}/reject/", {"reason": "x" * 501}, format="json"
    )
    assert long.status_code == 400


def test_approve_queues_the_admin_subscribe_task(alice, admin):
    client_for(alice).post(URL, {"url": CH}, format="json")
    item = ChannelRequest.objects.get()
    response = client_for(admin).post(
        f"{URL}{item.pk}/approve/", {}, format="json"
    )
    assert response.status_code == 200
    assert response.data["status"] == "approved"
    assert JobState.objects.filter(name="subscribe_to").count() == 1
    item.refresh_from_db()
    assert item.status == "approved" and item.decided_by == admin
    # channel row does not exist yet: nobody follows until the task creates it
    assert not ChannelFollow.objects.exists()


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


def test_subscribe_task_follows_all_requesters_when_channel_appears(
    alice, bob, admin, fake_youtube
):
    client_for(alice).post(URL, {"url": CH}, format="json")
    client_for(bob).post(URL, {"url": CH}, format="json")
    item = ChannelRequest.objects.get()
    client_for(admin).post(f"{URL}{item.pk}/approve/", {}, format="json")
    SubscriptionHandler(CH).subscribe(expected_type="channel")
    assert Channel.objects.get(pk=CH).subscribed
    assert set(
        ChannelFollow.objects.filter(channel_id=CH).values_list(
            "account__name", flat=True
        )
    ) == {"alice", "bob"}
    item.refresh_from_db()
    assert item.followed_at
    # a user who unfollows stays unfollowed on later resubscribes
    client_for(bob).delete(f"/api/channel/{CH}/follow/")
    SubscriptionHandler(CH).subscribe(expected_type="channel")
    assert not ChannelFollow.objects.filter(account=bob).exists()


def test_unresolved_handle_request_is_resolved_by_the_task(
    alice, admin, fake_youtube, monkeypatch
):
    from common.src import urlparser

    monkeypatch.setattr(
        urlparser.Parser, "_extract_channel_name", lambda self, url: CH
    )
    client_for(alice).post(URL, {"url": "@Handle"}, format="json")
    item = ChannelRequest.objects.get()
    client_for(admin).post(f"{URL}{item.pk}/approve/", {}, format="json")
    task_arg = item.url
    SubscriptionHandler(task_arg).subscribe(expected_type="channel")
    item.refresh_from_db()
    assert item.channel_id == CH
    assert ChannelFollow.objects.filter(account=alice, channel_id=CH).exists()


def test_approving_an_already_indexed_channel_follows_immediately(
    alice, admin
):
    client_for(alice).post(URL, {"url": CH}, format="json")
    Channel.objects.create(id=CH, name="Late")
    item = ChannelRequest.objects.get()
    client_for(admin).post(f"{URL}{item.pk}/approve/", {}, format="json")
    assert ChannelFollow.objects.filter(account=alice, channel_id=CH).exists()


def test_deleting_requester_removes_their_membership(alice, bob):
    client_for(alice).post(URL, {"url": CH}, format="json")
    client_for(bob).post(URL, {"url": CH}, format="json")
    bob.delete()
    assert ChannelRequest.objects.get().requesters.count() == 1
    alice.delete()
    assert not ChannelRequest.objects.exists()
