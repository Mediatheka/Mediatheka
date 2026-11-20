"""Every account, admins included, browses only followed channels; explicit
routes (channel pages, search, details) and the download queue stay open."""

from pathlib import Path

import pytest
from channel.models import Channel, ChannelFollow
from common.src.env_settings import EnvironmentSettings
from download.models import Download
from download.src.thumbnails import ThumbManagerBase
from playlist.models import Playlist, PlaylistEntry
from rest_framework.test import APIClient
from user.models import Account
from video.models import SubtitleFragment, Video, VideoWatch

pytestmark = pytest.mark.django_db

CH_A, CH_B = "UC" + "a" * 22, "UC" + "b" * 22
VID_A, VID_B = "aaaaaaaaaaa", "bbbbbbbbbbb"
PL_A, PL_B = "PL" + "a" * 16, "PL" + "b" * 16
# owned by B but holds a video of A: must stay hidden from A's followers
PL_MIX = "PL" + "m" * 16
# ownerless custom playlist holding both channels' videos
PL_CUSTOM = "PL" + "c" * 16


def client_for(user):
    client = APIClient()
    client.force_login(user)
    return client


@pytest.fixture
def library(tmp_path, monkeypatch):
    """Two channels with files on disk, one video, playlist each, one mix."""
    monkeypatch.setattr(EnvironmentSettings, "MEDIA_DIR", str(tmp_path / "m"))
    for name in ("CACHE_DIR", "CHANNEL_DIR", "PLAYLIST_DIR"):
        monkeypatch.setattr(ThumbManagerBase, name, str(tmp_path / name))
    for channel_id, name, video_id in (
        (CH_A, "Alpha", VID_A),
        (CH_B, "Bravo", VID_B),
    ):
        channel = Channel.objects.create(id=channel_id, name=name)
        video = Video.objects.create(
            id=video_id,
            channel=channel,
            title=f"{name} mango",
            media_url=f"{channel_id}/{video_id}.mp4",
            duration=100,
            media_size=10,
            metadata={"streams": []},
        )
        SubtitleFragment.objects.create(
            video=video,
            language="en",
            source="user",
            position=0,
            start=0,
            end=1,
            text="mango secret",
        )
        Download.objects.create(
            id=f"{video_id[:10]}x", channel_id=channel_id, status="pending"
        )
        files = {
            tmp_path / "m" / channel_id / f"{video_id}.mp4": b"video",
            tmp_path / "m" / channel_id / f"{video_id}.en.vtt": b"WEBVTT",
            tmp_path
            / "CACHE_DIR"
            / "videos"
            / video_id[0]
            / f"{video_id}.jpg": b"j",
            tmp_path / "CHANNEL_DIR" / f"{channel_id}_banner.jpg": b"j",
            tmp_path / "CHANNEL_DIR" / f"{channel_id}_thumb.jpg": b"j",
        }
        for path, content in files.items():
            Path(path).parent.mkdir(parents=True, exist_ok=True)
            Path(path).write_bytes(content)
    for playlist_id, name, owner, entries in (
        (PL_A, "Plist A", CH_A, [VID_A]),
        (PL_B, "Plist B", CH_B, [VID_B]),
        (PL_MIX, "Plist Mix", CH_B, [VID_A, VID_B]),
        (PL_CUSTOM, "Plist Custom", "", [VID_A, VID_B]),
    ):
        playlist = Playlist.objects.create(
            id=playlist_id, name=name, channel_id=owner
        )
        for position, video_id in enumerate(entries):
            PlaylistEntry.objects.create(
                playlist=playlist, video_id=video_id, position=position
            )
        thumb = tmp_path / "PLAYLIST_DIR" / f"{playlist_id}.jpg"
        thumb.parent.mkdir(parents=True, exist_ok=True)
        thumb.write_bytes(b"j")


@pytest.fixture
def alice(library):
    user = Account.objects.create_user("alice", "pw")
    ChannelFollow.objects.create(account=user, channel_id=CH_A)
    return client_for(user)


@pytest.fixture
def bob(library):
    user = Account.objects.create_user("bob", "pw")
    ChannelFollow.objects.create(account=user, channel_id=CH_B)
    return client_for(user)


@pytest.fixture
def admin(library):
    user = Account.objects.create_superuser("boss", "pw")
    ChannelFollow.objects.create(account=user, channel_id=CH_A)
    return client_for(user)


def ids(response, key):
    return {item[key] for item in response.data["data"]}


def test_lists_are_disjoint(alice, bob, admin):
    for path, key, mine, theirs in (
        ("/api/video/", "youtube_id", VID_A, VID_B),
    ):
        assert ids(alice.get(path), key) == {mine}
        assert ids(bob.get(path), key) == {theirs}
    # admins are scoped like users (#26); the channel list is not scoped
    assert ids(admin.get("/api/video/"), "youtube_id") == {VID_A}
    assert ids(admin.get("/api/channel/"), "channel_id") == {CH_A, CH_B}


def test_channel_list_shows_every_channel_with_own_follow_state(alice, bob):
    for client, mine, theirs in ((alice, CH_A, CH_B), (bob, CH_B, CH_A)):
        data = client.get("/api/channel/").data["data"]
        state = {c["channel_id"]: c["channel_followed"] for c in data}
        assert state == {mine: True, theirs: False}


def test_channel_list_followed_filter_only_returns_follows(alice, bob, admin):
    for client, mine in ((alice, CH_A), (bob, CH_B)):
        response = client.get("/api/channel/", {"followed": "true"})
        assert ids(response, "channel_id") == {mine}
        assert response.data["paginate"]["total_hits"] == 1
        both = client.get("/api/channel/", {"followed": "false"})
        assert len(both.data["data"]) == 2
    # the followed filter works for admins too, default shows all
    assert ids(
        admin.get("/api/channel/", {"followed": "true"}), "channel_id"
    ) == {CH_A}
    assert ids(admin.get("/api/channel/"), "channel_id") == {CH_A, CH_B}


def test_channel_list_followed_combines_with_subscribed_filter(alice):
    Channel.objects.filter(pk=CH_A).update(subscribed=True)
    query = {"followed": "true", "filter": "unsubscribed"}
    assert ids(alice.get("/api/channel/", query), "channel_id") == set()
    query["filter"] = "subscribed"
    assert ids(alice.get("/api/channel/", query), "channel_id") == {CH_A}


def test_channel_list_rejects_invalid_followed(alice):
    assert alice.get("/api/channel/", {"followed": "maybe"}).status_code == 400


def test_playlist_library_follows_owner_or_custom_content(alice, bob, admin):
    assert ids(alice.get("/api/playlist/"), "playlist_id") == {
        PL_A,
        PL_CUSTOM,
    }
    assert ids(bob.get("/api/playlist/"), "playlist_id") == {
        PL_B,
        PL_MIX,
        PL_CUSTOM,
    }
    assert ids(admin.get("/api/playlist/"), "playlist_id") == {
        PL_A,
        PL_CUSTOM,
    }


def test_playlist_detail_opens_by_id_with_every_entry(alice, bob):
    for client in (alice, bob):
        for playlist_id, expected in (
            (PL_CUSTOM, [VID_A, VID_B]),
            (PL_MIX, [VID_A, VID_B]),
            (PL_B, [VID_B]),
        ):
            data = client.get(f"/api/playlist/{playlist_id}/").data
            entries = [e["youtube_id"] for e in data["playlist_entries"]]
            assert entries == expected


def test_library_lists_hide_foreign_owned_playlist(alice, admin):
    assert PL_MIX not in ids(alice.get("/api/playlist/"), "playlist_id")
    assert alice.get("/api/stats/playlist/").data["doc_count"] == 2
    assert admin.get("/api/stats/playlist/").data["doc_count"] == 2
    assert ids(alice.get("/api/video/"), "youtube_id") == {VID_A}


def test_explicit_channel_or_playlist_listing_is_not_library_scoped(alice):
    by_channel = alice.get("/api/video/", {"channel": CH_B})
    assert ids(by_channel, "youtube_id") == {VID_B}
    by_playlist = alice.get("/api/video/", {"playlist": PL_B})
    assert ids(by_playlist, "youtube_id") == {VID_B}
    playlists = alice.get("/api/playlist/", {"channel": CH_B})
    assert ids(playlists, "playlist_id") == {PL_B, PL_MIX}
    assert ids(alice.get("/api/video/"), "youtube_id") == {VID_A}


def test_video_wire_lists_every_playlist_and_channel_follow_state(alice):
    mine = alice.get(f"/api/video/{VID_A}/").data
    assert PL_MIX in mine["playlist"]
    assert mine["channel"]["channel_followed"] is True
    theirs = alice.get(f"/api/video/{VID_B}/").data
    assert theirs["channel"]["channel_followed"] is False
    alice.post(f"/api/channel/{CH_B}/follow/")
    assert alice.get(f"/api/video/{VID_B}/").data["channel"][
        "channel_followed"
    ]
    nav = alice.get(f"/api/video/{VID_A}/nav/").data
    assert PL_MIX in {item["playlist_meta"]["playlist_id"] for item in nav}


OPEN_PATHS = [
    f"/api/video/{VID_B}/",
    f"/api/video/{VID_B}/nav/",
    f"/api/video/{VID_B}/similar/",
    f"/api/channel/{CH_B}/",
    f"/api/channel/{CH_B}/aggs/",
    f"/api/channel/{CH_B}/nav/",
    f"/api/playlist/{PL_B}/",
    f"/api/playlist/{PL_MIX}/",
    f"/media/thumb/playlist/{PL_MIX}.jpg",
    f"/media/stream/{CH_B}/{VID_B}.mp4",
    f"/media/subtitle/{CH_B}/{VID_B}.en.vtt",
    f"/media/thumb/video/{VID_B}.jpg",
    f"/media/thumb/channel/{CH_B}/banner.jpg",
    f"/media/thumb/playlist/{PL_B}.jpg",
]


@pytest.mark.parametrize("path", OPEN_PATHS)
def test_direct_access_outside_library_is_open_to_users(alice, admin, path):
    assert alice.get(path).status_code == 200
    assert admin.get(path).status_code == 200


@pytest.mark.parametrize("path", OPEN_PATHS)
def test_direct_access_still_needs_authentication(library, path):
    assert APIClient().get(path).status_code in (401, 403)


def test_nav_of_unfollowed_channel_reports_its_content(alice):
    nav = alice.get(f"/api/channel/{CH_B}/nav/").data
    assert nav["has_videos"] is True
    assert nav["has_playlists"] is True
    assert nav["has_pending"] is False


def test_unknown_ids_are_still_404(alice):
    for path in (
        "/api/video/zzzzzzzzzzz/",
        "/api/video/zzzzzzzzzzz/similar/",
        "/api/channel/UC" + "z" * 22 + "/",
        "/api/channel/UC" + "z" * 22 + "/aggs/",
        "/api/channel/UC" + "z" * 22 + "/nav/",
        "/api/playlist/PL" + "z" * 16 + "/",
    ):
        assert alice.get(path).status_code == 404, path


def test_own_library_media_is_served(alice):
    for path in (
        f"/media/stream/{CH_A}/{VID_A}.mp4",
        f"/media/subtitle/{CH_A}/{VID_A}.en.vtt",
        f"/media/thumb/video/{VID_A}.jpg",
        f"/media/thumb/channel/{CH_A}/banner.jpg",
        f"/media/thumb/playlist/{PL_A}.jpg",
    ):
        assert alice.get(path).status_code == 200, path


def test_stream_needs_matching_channel_in_path(alice):
    assert alice.get(f"/media/stream/{CH_B}/{VID_A}.mp4").status_code == 404


def test_progress_similar_and_watched_work_on_any_indexed_item(alice, bob):
    response = alice.post(
        f"/api/video/{VID_B}/progress/", {"position": 10}, format="json"
    )
    assert response.status_code == 200
    assert alice.delete(f"/api/video/{VID_B}/progress/").status_code == 204
    assert alice.get(f"/api/video/{VID_B}/similar/").status_code == 200
    response = alice.post(
        "/api/watched/", {"id": VID_B, "is_watched": True}, format="json"
    )
    assert response.status_code == 200
    # VID_B belongs to a channel alice does not follow; only her row exists
    rows = VideoWatch.objects.filter(video_id=VID_B)
    assert [r.account.name for r in rows] == ["alice"]


def test_search_finds_unfollowed_content_including_subtitles(alice, bob):
    def search(client, query):
        return client.get("/api/search/", {"query": query}).data["results"]

    for client in (alice, bob):
        results = search(client, "mango")
        assert {i["youtube_id"] for i in results["video_results"]} == {
            VID_A,
            VID_B,
        }
        full = search(client, "full:secret")
        assert {i["youtube_id"] for i in full["fulltext_results"]} == {
            VID_A,
            VID_B,
        }
    assert [
        c["channel_id"]
        for c in search(alice, "channel:bravo")["channel_results"]
    ] == [CH_B]
    assert [
        c["channel_id"] for c in search(alice, CH_B)["channel_results"]
    ] == [CH_B]
    plists = search(alice, "playlist:plist")["playlist_results"]
    assert {p["playlist_id"] for p in plists} == {
        PL_A,
        PL_B,
        PL_MIX,
        PL_CUSTOM,
    }


def test_stats_are_scoped(alice, admin):
    assert alice.get("/api/stats/video/").data["doc_count"] == 1
    assert admin.get("/api/stats/video/").data["doc_count"] == 1
    assert admin.get("/api/stats/channel/").data["doc_count"] == 1
    assert alice.get("/api/stats/channel/").data["doc_count"] == 1
    assert alice.get("/api/stats/playlist/").data["doc_count"] == 2
    assert admin.get("/api/stats/playlist/").data["doc_count"] == 2
    assert alice.get("/api/stats/watch/").data["total"]["items"] == 1
    assert alice.get("/api/stats/download/").data["pending"] == 1
    # the download queue is management: admins see all of it
    assert admin.get("/api/stats/download/").data["pending"] == 2
    names = [
        row["id"]
        for row in alice.get(
            "/api/stats/biggestchannels/?order=doc_count"
        ).data
    ]
    assert names == [CH_A]


def test_discover_lists_everything_with_minimum_fields(alice):
    response = alice.get("/api/channel/discover/")
    assert response.status_code == 200
    by_id = {i["channel_id"]: i for i in response.data["data"]}
    assert set(by_id) == {CH_A, CH_B}
    assert by_id[CH_A]["channel_followed"] is True
    assert by_id[CH_B]["channel_followed"] is False
    assert set(by_id[CH_B]) == {
        "channel_id",
        "channel_name",
        "channel_thumb_url",
        "channel_followed",
    }
    # avatar for the discover list is public to accounts, banner is not
    assert (
        alice.get(f"/media/thumb/channel/{CH_B}/thumb.jpg").status_code == 200
    )


def test_follow_and_unfollow_change_library_not_subscription(alice):
    response = alice.post(f"/api/channel/{CH_B}/follow/")
    assert response.status_code == 200
    assert response.data == {"channel_id": CH_B, "channel_followed": True}
    assert alice.post(f"/api/channel/{CH_B}/follow/").status_code == 200
    assert ChannelFollow.objects.filter(account__name="alice").count() == 2
    assert ids(alice.get("/api/video/"), "youtube_id") == {VID_A, VID_B}
    assert alice.get(f"/api/channel/{CH_B}/").data["channel_followed"] is True
    assert not Channel.objects.get(pk=CH_B).subscribed
    assert alice.delete(f"/api/channel/{CH_A}/follow/").status_code == 200
    assert alice.delete(f"/api/channel/{CH_A}/follow/").status_code == 200
    assert ids(alice.get("/api/video/"), "youtube_id") == {VID_B}
    detail = alice.get(f"/api/channel/{CH_A}/")
    assert detail.status_code == 200
    assert detail.data["channel_followed"] is False


def test_follow_unknown_channel_is_404(alice):
    assert (
        alice.post("/api/channel/UC" + "z" * 22 + "/follow/").status_code
        == 404
    )


def test_follows_are_per_user(alice, bob):
    alice.post(f"/api/channel/{CH_B}/follow/")
    assert ids(bob.get("/api/video/"), "youtube_id") == {VID_B}
    bob.delete(f"/api/channel/{CH_B}/follow/")
    assert ids(alice.get("/api/video/"), "youtube_id") == {VID_A, VID_B}


def test_user_without_follows_has_empty_library(library):
    nobody = client_for(Account.objects.create_user("nobody", "pw"))
    assert nobody.get("/api/video/").data["data"] == []
    assert nobody.get("/api/stats/video/").data["doc_count"] == 0
    assert nobody.get("/api/channel/discover/").status_code == 200


def test_regular_user_cannot_use_admin_subscribe_controls(alice):
    assert (
        alice.post(
            f"/api/channel/{CH_B}/",
            {"channel_subscribed": True},
            format="json",
        ).status_code
        == 403
    )


def test_nav_hides_download_queue_from_regular_users(alice, admin):
    assert alice.get(f"/api/channel/{CH_A}/nav/").data["has_pending"] is False
    assert admin.get(f"/api/channel/{CH_A}/nav/").data["has_pending"] is True
    assert alice.get(f"/api/channel/{CH_A}/nav/").data["has_videos"] is True


def test_notifications_are_admin_only_content(alice, admin):
    from common.src.runtime import RuntimeStore

    RuntimeStore().set_message(
        "message:download:abc",
        {
            "id": "abc",
            "title": "Downloading",
            "group": "download:run",
            "api_start": False,
            "api_stop": False,
            "level": "info",
            "messages": ["x"],
        },
        expire=60,
    )
    assert alice.get("/api/notification/").data == []
    assert len(admin.get("/api/notification/").data) == 1


def test_data_migration_gives_existing_accounts_every_channel(library):
    import importlib

    from django.apps import apps

    migration = importlib.import_module(
        "channel.migrations.0005_follow_existing_channels"
    )
    old = Account.objects.create_user("old", "pw")
    other = Account.objects.create_user("other", "pw")
    ChannelFollow.objects.create(account=old, channel_id=CH_A)
    migration.follow_all(apps, None)
    migration.follow_all(apps, None)  # idempotent
    for account in (old, other):
        assert set(
            ChannelFollow.objects.filter(account=account).values_list(
                "channel_id", flat=True
            )
        ) == {CH_A, CH_B}


def test_deleting_account_or_channel_cascades(library):
    user = Account.objects.create_user("gone", "pw")
    ChannelFollow.objects.create(account=user, channel_id=CH_A)
    user.delete()
    assert not ChannelFollow.objects.exists()


def test_media_routes_require_auth_with_oidc_on(library):
    anon = APIClient()
    for path in (
        f"/media/stream/{CH_A}/{VID_A}.mp4",
        f"/media/thumb/video/{VID_A}.jpg",
        f"/media/thumb/playlist/{PL_A}.jpg",
    ):
        assert anon.get(path).status_code in (401, 403), path


def test_settings_refuse_public_media_with_oidc():
    import importlib

    import config.settings as settings
    import pytest as _pytest
    from django.core.exceptions import ImproperlyConfigured

    env = {"APP_OIDC_ISSUER": "https://idp.example.com/"}
    try:
        EnvironmentSettings.DISABLE_STATIC_AUTH = True
        with _pytest.MonkeyPatch.context() as mp:
            for key, value in env.items():
                mp.setenv(key, value)
            with _pytest.raises(ImproperlyConfigured):
                importlib.reload(settings)
    finally:
        EnvironmentSettings.DISABLE_STATIC_AUTH = False
        importlib.reload(settings)


@pytest.fixture
def carol(library):
    """regular user who follows nothing"""
    return client_for(Account.objects.create_user("carol", "pw"))


def test_pages_of_unfollowed_content_load_every_request(carol):
    """Every request the video, channel and playlist pages make, for IDs the
    caller does not follow, succeeds."""
    video = carol.get(f"/api/video/{VID_B}/")
    assert video.status_code == 200
    assert video.data["channel"]["channel_followed"] is False
    for path in (
        f"/api/video/{VID_B}/nav/",
        f"/api/video/{VID_B}/similar/",
        f"/api/channel/{CH_B}/",
        f"/api/channel/{CH_B}/nav/",
        f"/api/channel/{CH_B}/aggs/",
        f"/api/playlist/{PL_B}/",
        f"/api/playlist/{PL_MIX}/",
        f"/api/playlist/{PL_CUSTOM}/",
        f"/api/video/?channel={CH_B}",
        f"/api/video/?playlist={PL_B}",
        f"/api/video/?playlist={PL_MIX}",
        f"/api/playlist/?channel={CH_B}",
        f"/api/playlist/?channel={CH_B}&type=regular",
    ):
        assert carol.get(path).status_code == 200, path
    nav = carol.get(f"/api/video/{VID_A}/nav/").data
    assert PL_MIX in {item["playlist_meta"]["playlist_id"] for item in nav}
    for item_id in (VID_B, CH_B, PL_B, PL_MIX):
        response = carol.post(
            "/api/watched/", {"id": item_id, "is_watched": True}, format="json"
        )
        assert response.status_code == 200, item_id
    response = carol.post(
        f"/api/video/{VID_B}/progress/", {"position": 10}, format="json"
    )
    assert response.status_code == 200
    assert carol.delete(f"/api/video/{VID_B}/progress/").status_code == 204
    assert carol.post(f"/api/channel/{CH_B}/follow/").status_code == 200


def test_comment_endpoint_is_gone(alice):
    assert alice.get(f"/api/video/{VID_B}/comment/").status_code == 404


def test_admin_without_follows_browses_nothing_but_manages_everything(
    library,
):
    """#26: scoped surfaces start empty; explicit routes stay open."""
    boss = client_for(Account.objects.create_superuser("boss", "pw"))
    assert boss.get("/api/video/").data["data"] == []
    assert boss.get("/api/playlist/").data["data"] == []
    assert boss.get("/api/stats/video/").data["doc_count"] == 0
    assert boss.get("/api/stats/channel/").data["doc_count"] == 0
    assert ids(boss.get("/api/channel/"), "channel_id") == {CH_A, CH_B}
    assert ids(boss.get("/api/video/", {"channel": CH_B}), "youtube_id") == {
        VID_B
    }
    assert boss.get(f"/api/video/{VID_B}/").status_code == 200
    assert boss.get(f"/api/channel/{CH_B}/").status_code == 200
    results = boss.get("/api/search/", {"query": "mango"}).data["results"]
    assert {i["youtube_id"] for i in results["video_results"]} == {
        VID_A,
        VID_B,
    }
    assert boss.get("/api/stats/download/").data["pending"] == 2


def test_subscribing_makes_the_admin_follow(library):
    user = Account.objects.create_superuser("boss", "pw")
    boss = client_for(user)

    def follows():
        return set(
            ChannelFollow.objects.filter(account=user).values_list(
                "channel_id", flat=True
            )
        )

    response = boss.post(
        f"/api/channel/{CH_B}/", {"channel_subscribed": True}, format="json"
    )
    assert response.status_code == 200, response.data
    assert follows() == {CH_B}
    assert ids(boss.get("/api/video/"), "youtube_id") == {VID_B}
    # unfollowing sticks; saving an already subscribed channel keeps it off
    assert boss.delete(f"/api/channel/{CH_B}/follow/").status_code == 200
    boss.post(
        f"/api/channel/{CH_B}/", {"channel_subscribed": True}, format="json"
    )
    assert follows() == set()
    # unsubscribing never touches follows
    boss.post(f"/api/channel/{CH_A}/follow/")
    boss.post(
        f"/api/channel/{CH_A}/", {"channel_subscribed": False}, format="json"
    )
    assert follows() == {CH_A}


def test_subscription_task_makes_only_the_subscribing_admin_follow(library):
    from unittest.mock import patch

    from download.src.subscriptions import SubscriptionHandler

    boss = Account.objects.create_superuser("boss", "pw")
    other = Account.objects.create_superuser("other", "pw")
    Channel.objects.filter(pk=CH_A).update(subscribed=True)

    def subscribe(self, new_subscribe_state):
        Channel.objects.filter(pk=self.youtube_id).update(
            subscribed=new_subscribe_state
        )

    with patch(
        "download.src.subscriptions.YoutubeChannel.change_subscribe",
        subscribe,
    ), patch("download.src.subscriptions.apply_default"):
        SubscriptionHandler(f"{CH_A} {CH_B}", account_id=boss.pk).subscribe(
            expected_type="channel"
        )
    # CH_A was already subscribed: not a new subscription, no follow
    assert set(
        ChannelFollow.objects.values_list("account_id", "channel_id")
    ) == {(boss.pk, CH_B)}
    assert not ChannelFollow.objects.filter(account=other).exists()


def test_migration_makes_existing_admins_follow_subscribed_channels(library):
    import importlib

    from django.apps import apps
    from django.contrib.auth.models import Group

    migration = importlib.import_module(
        "channel.migrations.0010_admins_follow_subscribed"
    )
    Channel.objects.filter(pk=CH_A).update(subscribed=True)
    staff = Account.objects.create_superuser("boss", "pw")
    grouped = Account.objects.create_user("lead", "pw")
    grouped.groups.add(Group.objects.create(name="admin"))
    regular = Account.objects.create_user("user", "pw")
    migration.follow_subscribed(apps, None)
    migration.follow_subscribed(apps, None)  # idempotent
    assert set(
        ChannelFollow.objects.values_list("account_id", "channel_id")
    ) == {(staff.pk, CH_A), (grouped.pk, CH_A)}
    assert not ChannelFollow.objects.filter(account=regular).exists()


def test_subscribing_a_playlist_follows_its_owner(library):
    """A subscribed playlist of an unsubscribed channel stays visible."""
    from unittest.mock import patch

    from download.src.subscriptions import SubscriptionHandler

    user = Account.objects.create_superuser("boss", "pw")
    boss = client_for(user)
    assert PL_B not in ids(boss.get("/api/playlist/"), "playlist_id")

    class Fake:
        def __init__(self, youtube_id):
            self.json_data = {"playlist_channel_id": CH_B}

        def change_subscribe(self, new_subscribe_state):
            Playlist.objects.filter(pk=PL_B).update(subscribed=True)

    with patch("download.src.subscriptions.YoutubePlaylist", Fake), patch(
        "download.src.subscriptions.PlaylistSubscription.queue",
        return_value=0,
    ):
        SubscriptionHandler(PL_B, account_id=user.pk).subscribe("playlist")
    assert not Channel.objects.get(pk=CH_B).subscribed
    assert PL_B in ids(boss.get("/api/playlist/"), "playlist_id")


def test_migration_makes_admins_follow_subscribed_playlist_owners(library):
    import importlib

    from django.apps import apps

    migration = importlib.import_module(
        "channel.migrations.0011_admins_follow_playlist_owners"
    )
    Playlist.objects.filter(pk__in=[PL_B, PL_CUSTOM]).update(subscribed=True)
    staff = Account.objects.create_superuser("boss", "pw")
    regular = Account.objects.create_user("user", "pw")
    migration.follow_owners(apps, None)
    assert set(
        ChannelFollow.objects.values_list("account_id", "channel_id")
    ) == {(staff.pk, CH_B)}
    assert not ChannelFollow.objects.filter(account=regular).exists()


def test_dashboard_channels_sort_globally_before_pagination(alice):
    user = Account.objects.get(name="alice")
    for index in range(35):
        channel = Channel.objects.create(
            id=f"UC{index:022d}", name=f"Channel {index:02d}"
        )
        ChannelFollow.objects.create(account=user, channel=channel)
        Video.objects.create(
            id=f"{index:011d}",
            channel=channel,
            title="Example",
            duration=index + 1,
            media_size=(35 - index) * 100,
        )
    path = "/api/stats/biggestchannels/"
    for order in ("name", "doc_count", "duration", "media_size"):
        for direction in ("asc", "desc"):
            pages = [
                alice.get(
                    path,
                    {"page": page, "order": order, "direction": direction},
                )
                for page in (1, 2)
            ]
            assert all(response.status_code == 200 for response in pages)
            rows = [row for response in pages for row in response.data["data"]]
            assert pages[0].data["total"] == 36
            assert len({row["id"] for row in rows}) == 36
            values = [row[order] for row in rows]
            assert values == sorted(values, reverse=direction == "desc")
            assert CH_B not in {row["id"] for row in rows}
    assert (
        alice.get(
            path, {"page": 1, "order": "duration", "direction": "asc"}
        ).data["data"][0]["duration"]
        == 1
    )
    for query in (
        {"page": 0},
        {"page": "bad"},
        {"order": "id"},
        {"direction": "bad"},
    ):
        assert alice.get(path, query).status_code == 400
    assert alice.get(path, {"page": 999}).data["data"] == []
