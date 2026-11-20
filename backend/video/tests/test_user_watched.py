"""Watched state is per account; cleanup needs every follower to agree."""

import pytest
from channel.models import Channel, ChannelFollow
from playlist.models import Playlist, PlaylistEntry
from rest_framework.test import APIClient
from user.models import Account
from video.models import Video, VideoWatch

pytestmark = pytest.mark.django_db

CH = "UC" + "a" * 22
PL = "PL" + "a" * 16
VIDS = ["aaaaaaaaaaa", "bbbbbbbbbbb"]


def client_for(user):
    client = APIClient()
    client.force_login(user)
    return client


@pytest.fixture
def library():
    channel = Channel.objects.create(id=CH, name="Alpha")
    for video_id in VIDS:
        Video.objects.create(
            id=video_id,
            channel=channel,
            title=video_id,
            media_url=f"{CH}/{video_id}.mp4",
            duration=100,
            metadata={"streams": []},
        )
    playlist = Playlist.objects.create(id=PL, name="List", channel_id=CH)
    for position, video_id in enumerate(VIDS):
        PlaylistEntry.objects.create(
            playlist=playlist, video_id=video_id, position=position
        )


@pytest.fixture
def users(library):
    made = []
    for name in ("alice", "bob"):
        user = Account.objects.create_user(name, "pw")
        ChannelFollow.objects.create(account=user, channel_id=CH)
        made.append(user)
    return made


def mark(client, target, value=True):
    response = client.post(
        "/api/watched/", {"id": target, "is_watched": value}, format="json"
    )
    assert response.status_code == 200
    return response


def watched_ids(user):
    return set(
        VideoWatch.objects.filter(account=user).values_list(
            "video_id", flat=True
        )
    )


def player(client, video_id):
    return client.get(f"/api/video/{video_id}/").data["player"]


def test_video_state_is_independent(users):
    alice, bob = users
    mark(client_for(alice), VIDS[0])
    assert watched_ids(alice) == {VIDS[0]}
    assert watched_ids(bob) == set()
    assert player(client_for(alice), VIDS[0])["watched"] is True
    assert "watched_date" in player(client_for(alice), VIDS[0])
    other = player(client_for(bob), VIDS[0])
    assert other["watched"] is False
    assert "watched_date" not in other
    mark(client_for(bob), VIDS[0])
    mark(client_for(alice), VIDS[0], False)
    assert watched_ids(alice) == set()
    assert watched_ids(bob) == {VIDS[0]}


def test_channel_and_playlist_bulk_are_independent(users):
    alice, bob = users
    mark(client_for(alice), CH)
    assert watched_ids(alice) == set(VIDS)
    assert watched_ids(bob) == set()
    mark(client_for(bob), PL)
    assert watched_ids(bob) == set(VIDS)
    mark(client_for(alice), PL, False)
    assert watched_ids(alice) == set()
    assert watched_ids(bob) == set(VIDS)
    # repeating a bulk mark keeps one row per video
    mark(client_for(bob), CH)
    assert VideoWatch.objects.filter(account=bob).count() == 2


def test_hide_watched_filter_and_lists_per_user(users):
    alice, bob = users
    mark(client_for(alice), VIDS[0])
    a, b = client_for(alice), client_for(bob)

    def listed(client, watch):
        data = client.get("/api/video/", {"watch": watch}).data["data"]
        return {item["youtube_id"] for item in data}

    assert listed(a, "watched") == {VIDS[0]}
    assert listed(a, "unwatched") == {VIDS[1]}
    assert listed(b, "watched") == set()
    assert listed(b, "unwatched") == set(VIDS)
    rows = {
        i["youtube_id"]: i["player"]["watched"]
        for i in b.get("/api/video/").data["data"]
    }
    assert rows == {VIDS[0]: False, VIDS[1]: False}
    found = a.get("/api/search/", {"query": VIDS[0]}).data["results"]
    assert found["video_results"][0]["player"]["watched"] is True
    found = b.get("/api/search/", {"query": VIDS[0]}).data["results"]
    assert found["video_results"][0]["player"]["watched"] is False


def test_watch_stats_per_user(users):
    alice, bob = users
    mark(client_for(alice), VIDS[0])
    mine = client_for(alice).get("/api/stats/watch/").data
    theirs = client_for(bob).get("/api/stats/watch/").data
    assert (mine["watched"]["items"], mine["unwatched"]["items"]) == (1, 1)
    assert (theirs["watched"]["items"], theirs["unwatched"]["items"]) == (0, 2)


def test_progress_completion_marks_only_current_user(users):
    alice, bob = users
    response = client_for(alice).post(
        f"/api/video/{VIDS[0]}/progress/", {"position": 99}, format="json"
    )
    assert response.status_code == 200
    assert response.data["watched"] is True
    assert watched_ids(alice) == {VIDS[0]}
    assert watched_ids(bob) == set()
    # bob starting the same video is not shown as already watched
    early = client_for(bob).post(
        f"/api/video/{VIDS[0]}/progress/", {"position": 10}, format="json"
    )
    assert early.data["watched"] is False


def test_playlist_move_skips_only_own_watched(users):
    from playlist.src.index import YoutubePlaylist

    alice, bob = users
    mark(client_for(alice), VIDS[0])
    playlist = YoutubePlaylist(PL)
    assert playlist.get_video_is_watched(VIDS[0], alice.pk)
    assert not playlist.get_video_is_watched(VIDS[0], bob.pk)


def test_watched_never_deletes_videos(users):
    """Archive rule: watched state alone never removes a video."""
    for user in users:
        mark(client_for(user), CH)
    assert Video.objects.count() == len(VIDS)


def test_accounts_cascade(users):
    alice, _ = users
    mark(client_for(alice), CH)
    alice.delete()
    assert not VideoWatch.objects.exists()
    Video.objects.filter(pk=VIDS[0]).delete()
    assert not VideoWatch.objects.filter(video_id=VIDS[0]).exists()


@pytest.mark.django_db(transaction=True)
def test_migrations_from_previous_main_schema_to_head():
    """f0dcffd4 schema with shared watched flags and `autodelete_days`."""
    from django.db import connection
    from django.db.migrations.executor import MigrationExecutor

    before = [
        ("video", "0003_alter_video_description"),
        ("channel", "0006_channelrequest"),
        ("appsettings", "0001_initial"),
    ]
    leaves = {
        node
        for node in MigrationExecutor(connection).loader.graph.leaf_nodes()
        if node[0] == "user"
    }
    after = MigrationExecutor(connection).loader.graph.leaf_nodes()
    executor = MigrationExecutor(connection)
    executor.migrate(before)
    old = executor.loader.project_state(before + sorted(leaves)).apps
    channel = old.get_model("channel", "Channel").objects.create(
        id=CH,
        name="Alpha",
        overrides={"autodelete_days": 7, "download_format": "best"},
    )
    settings_model = old.get_model("appsettings", "ApplicationSettings")
    sections = {"downloads": {"autodelete_days": 30, "limit_speed": 5}}
    settings_model.objects.update_or_create(
        pk=1, defaults={"sections": sections}
    )
    video = old.get_model("video", "Video")
    for video_id, watched, stamp in (
        (VIDS[0], True, 42),
        (VIDS[1], True, None),
        ("ccccccccccc", False, None),
    ):
        video.objects.create(
            id=video_id, channel=channel, watched=watched, watched_at=stamp
        )
    account = old.get_model("user", "Account")
    ids = [
        account.objects.create(name=name, password="x").pk
        for name in ("one", "two")
    ]
    try:
        executor = MigrationExecutor(connection)
        executor.migrate(after)
        rows = VideoWatch.objects.values_list(
            "account_id", "video_id", "watched_at"
        )
        assert len(rows) == 4  # unwatched video and missing owners add none
        for account_id in ids:
            mine = {v: t for a, v, t in rows if a == account_id}
            assert set(mine) == set(VIDS)
            assert mine[VIDS[0]] == 42
            assert mine[VIDS[1]] > 1_000_000_000
        from appsettings.models import ApplicationSettings
        from channel.models import Channel

        assert Channel.objects.get(pk=CH).overrides == {
            "download_format": "best"
        }
        assert ApplicationSettings.objects.get(pk=1).sections == {
            "downloads": {"limit_speed": 5}
        }
    finally:
        MigrationExecutor(connection).migrate(after)


def test_watched_unknown_or_malformed_id_is_client_error(users):
    # the Jellyfin plugin posts ids of items the archive may no longer have
    alice, _ = users
    client = client_for(alice)
    for target in ("zzzzzzzzzzz", "zz"):
        response = client.post(
            "/api/watched/",
            {"id": target, "is_watched": True},
            format="json",
        )
        assert response.status_code == 400
        assert "error" in response.data
    assert watched_ids(alice) == set()
