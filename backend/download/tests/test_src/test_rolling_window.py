"""Bounded regular-video retention fails closed before pruning."""

from unittest.mock import Mock, patch

import pytest
from channel.serializers import ChannelOverwriteSerializer
from download.src.rolling_window import RollingWindow, window_size
from download.src.subscriptions import ChannelSubscription
from video.src.constants import VideoTypeEnum

MODULE = "download.src.rolling_window"


@pytest.fixture
def subscribed(db):
    from channel.models import Channel

    return Channel.objects.create(
        id="c", subscribed=True, overrides={"rolling_window_size": 2}
    )


@pytest.mark.parametrize(
    "value", [True, False, 0, -1, 1.0, "3", [], {}, 2147483648]
)
def test_invalid_sizes(value):
    with pytest.raises(ValueError):
        window_size({"rolling_window_size": value})
    assert not ChannelOverwriteSerializer(
        data={"rolling_window_size": value}
    ).is_valid()


@pytest.mark.parametrize("value", [None, 1, 30, 2147483647])
def test_valid_sizes(value):
    assert window_size({"rolling_window_size": value}) == value
    assert ChannelOverwriteSerializer(
        data={"rolling_window_size": value}
    ).is_valid()


def test_page_size_override_only_regular_videos():
    scanner = ChannelSubscription.__new__(ChannelSubscription)
    scanner.config = {
        "subscriptions": {
            "channel_size": 50,
            "shorts_channel_size": 7,
            "live_channel_size": 8,
        }
    }
    queries = scanner._process_channel_urls(
        [
            {
                "channel_id": "c",
                "channel_tabs": ["videos", "shorts", "streams"],
                "channel_overwrites": {"rolling_window_size": 2},
            }
        ]
    )
    assert {q["vid_type"]: q["limit"] for q in queries} == {
        VideoTypeEnum.VIDEOS: 2,
        VideoTypeEnum.SHORTS: 7,
        VideoTypeEnum.STREAMS: 8,
    }


@pytest.mark.parametrize(
    "entries,pending,error,deleted",
    [
        ([{"id": "new"}], [], None, True),
        ([{"id": "new"}], [{"youtube_id": "new"}], None, False),
        ([], [], None, False),
        (None, [], ValueError("fetch failed"), False),
        (None, [], ConnectionError("offline"), False),
    ],
)
def test_reconcile(subscribed, entries, pending, error, deleted):
    rolling = RollingWindow("c", {"subscriptions": {"channel_size": 50}})
    rolling.settings = Mock(return_value={"rolling_window_size": 2})
    rolling.pinned = Mock(return_value=set())
    with patch(
        f"{MODULE}.get_last_channel_videos",
        return_value=entries,
        side_effect=error,
    ) as fetch, patch(f"{MODULE}.delete_and_ignore") as remove, patch(
        f"{MODULE}.Download.objects.filter"
    ) as downloads, patch(
        f"{MODULE}.Video.objects.filter"
    ) as videos:
        downloads.return_value.values_list.return_value = [
            (item["youtube_id"], {}) for item in pending
        ]
        videos.return_value = [
            Mock(pk="new", video_type="videos"),
            Mock(pk="old", video_type="videos"),
            Mock(pk="short", video_type="shorts"),
            Mock(pk="live", video_type="streams"),
        ]
        with patch(f"{MODULE}.Video.objects.filter") as archive, patch(
            f"{MODULE}.video_data",
            side_effect=lambda obj: {
                "youtube_id": obj.pk,
                "vid_type": (
                    "videos"
                    if obj.pk in {"new", "old"}
                    else "shorts" if obj.pk == "short" else "streams"
                ),
            },
        ):
            archive.return_value = videos.return_value
            rolling.reconcile()
        fetch.assert_called_once_with(
            "c", rolling.config, limit=2, query_filter=VideoTypeEnum.VIDEOS
        )
        if deleted:
            remove.assert_called_once_with(
                [{"youtube_id": "old", "vid_type": "videos"}]
            )
            downloads.assert_called_once_with(
                channel_id="c", status="pending", video_type="videos"
            )
        else:
            remove.assert_not_called()
        rolling.settings.assert_called_once()


def test_flat_fetch_is_bounded_and_discards_error_response():
    from channel.src.remote_query import get_last_channel_videos

    with patch("channel.src.remote_query.YtWrap") as wrapper:
        wrapper.return_value.extract.return_value = (
            {"entries": [{"id": "new"}]},
            None,
        )
        assert get_last_channel_videos(
            "c", {}, limit=2, query_filter=VideoTypeEnum.VIDEOS
        ) == [{"id": "new", "vid_type": "videos"}]
        assert wrapper.call_args.args[0] == {
            "skip_download": True,
            "extract_flat": True,
            "playlist_items": ":2:1",
        }
        wrapper.return_value.extract.return_value = (
            {"entries": [{"id": "partial"}]},
            "failed",
        )
        assert (
            get_last_channel_videos(
                "c", {}, limit=2, query_filter=VideoTypeEnum.VIDEOS
            )
            == []
        )


def _reconcile_output(
    capsys, entries, pending, task=None, settings=None, pinned=()
):
    rolling = RollingWindow("c", {"subscriptions": {"channel_size": 50}}, task)
    rolling.pinned = Mock(return_value=set(pinned))
    rolling.settings = Mock(
        return_value=(
            {"rolling_window_size": 2} if settings is None else settings
        )
    )
    with patch(
        f"{MODULE}.get_last_channel_videos", return_value=entries
    ), patch(f"{MODULE}.delete_and_ignore") as remove, patch(
        f"{MODULE}.Download.objects.filter"
    ) as downloads, patch(
        f"{MODULE}.Video.objects.filter",
        return_value=[
            Mock(pk="new", video_type="videos"),
            Mock(pk="old", video_type="videos"),
            Mock(pk="short", video_type="shorts"),
        ],
    ), patch(
        f"{MODULE}.video_data", side_effect=lambda obj: {"youtube_id": obj.pk}
    ):
        downloads.return_value.values_list.return_value = (
            [("queued", {})] if pending else []
        )
        rolling.reconcile()
    return capsys.readouterr().out, remove


def test_reconcile_logs_counts(subscribed, capsys):
    out, remove = _reconcile_output(capsys, [{"id": "new"}], False)
    assert out == (
        "c: rolling window size=2 fetched=1 archived=2 pinned=0 deleted=1\n"
    )
    remove.assert_called_once_with([{"youtube_id": "old"}])


def test_subscribed_playlist_video_outside_window_survives(subscribed, capsys):
    out, remove = _reconcile_output(
        capsys, [{"id": "new"}], False, pinned={"old"}
    )
    assert out == (
        "c: rolling window size=2 fetched=1 archived=2 pinned=1 deleted=0\n"
    )
    remove.assert_called_once_with([])


def test_queued_playlist_video_does_not_postpone_pruning(subscribed, capsys):
    out, remove = _reconcile_output(
        capsys, [{"id": "new"}], True, pinned={"queued"}
    )
    assert "deleted=1" in out
    remove.assert_called_once_with([{"youtube_id": "old"}])


def test_queued_window_video_postpones_even_when_pinned(subscribed, capsys):
    out, remove = _reconcile_output(
        capsys, [{"id": "new"}, {"id": "queued"}], True, pinned={"queued"}
    )
    assert out == "c: rolling window skipped, pending downloads\n"
    remove.assert_not_called()


@pytest.mark.django_db
def test_only_subscribed_and_custom_playlists_pin():
    from playlist.models import Playlist, PlaylistEntry

    for pk, subscribed, kind in [
        ("subscribed", True, "regular"),
        ("indexed", False, "regular"),
        ("custom", False, "custom"),
    ]:
        playlist = Playlist.objects.create(
            id=pk, subscribed=subscribed, playlist_type=kind
        )
        PlaylistEntry.objects.create(
            playlist=playlist, video_id=f"in-{pk}", position=0
        )
    ids = {"in-subscribed", "in-indexed", "in-custom", "elsewhere"}
    assert RollingWindow.pinned(ids) == {"in-subscribed", "in-custom"}
    assert RollingWindow.pinned(set()) == set()
    Playlist.objects.filter(pk="subscribed").update(subscribed=False)
    assert RollingWindow.pinned(ids) == {"in-custom"}


@pytest.mark.parametrize(
    "kwargs,entries,pending,reason",
    [
        ({"settings": {}}, [{"id": "new"}], False, "disabled"),
        ({}, [], False, "empty or invalid fetch"),
        ({}, [{"id": ""}], False, "empty or invalid fetch"),
        ({}, [{"id": "new"}], True, "pending downloads"),
        (
            {"task": Mock(is_stopped=Mock(return_value=True))},
            [{"id": "new"}],
            False,
            "stopped",
        ),
    ],
)
def test_reconcile_logs_skip_reason(capsys, kwargs, entries, pending, reason):
    out, remove = _reconcile_output(capsys, entries, pending, **kwargs)
    assert out == f"c: rolling window skipped, {reason}\n"
    remove.assert_not_called()


def test_reconcile_logs_fetch_failure(capsys):
    rolling = RollingWindow("c", {"subscriptions": {"channel_size": 50}})
    rolling.settings = Mock(return_value={"rolling_window_size": 2})
    with patch(
        f"{MODULE}.get_last_channel_videos", side_effect=ValueError("boom")
    ):
        rolling.reconcile()
    assert (
        capsys.readouterr().out
        == "c: rolling window skipped, fetch failed: boom\n"
    )


@pytest.mark.django_db
def test_failed_pending_download_does_not_block_pruning(capsys, monkeypatch):
    """#32: a failed row stays pending forever; the window still prunes."""
    from channel.models import Channel
    from download.models import Download
    from video.models import Video

    channel = Channel.objects.create(
        id="errored-channel",
        name="Errored",
        subscribed=True,
        overrides={"rolling_window_size": 2},
    )
    for index in range(3):
        Video.objects.create(
            id=f"archived-{index}",
            channel=channel,
            title=f"Video {index}",
            video_type="videos",
        )
    Download.objects.create(
        id="members-only",
        channel_id=channel.pk,
        status="pending",
        video_type="videos",
        metadata={"message": "Join this channel to get access"},
    )

    def delete_media(instance):
        Video.objects.filter(pk=instance.youtube_id).delete()

    monkeypatch.setattr(
        "download.src.queue.YoutubeVideo.delete_media_file", delete_media
    )
    with patch(
        f"{MODULE}.get_last_channel_videos",
        return_value=[{"id": "archived-2"}, {"id": "archived-1"}],
    ):
        RollingWindow(
            channel.pk, {"subscriptions": {"channel_size": 50}}
        ).reconcile()

    assert set(Video.objects.values_list("pk", flat=True)) == {
        "archived-1",
        "archived-2",
    }
    assert Download.objects.get(pk="archived-0").status == "ignore"
    assert Download.objects.get(pk="members-only").status == "pending"
    assert capsys.readouterr().out == (
        "errored-channel: rolling window size=2 fetched=2 archived=3 "
        "pinned=0 deleted=1 errored=1\n"
    )


@pytest.mark.django_db
def test_downloadable_pending_row_still_postpones_pruning(capsys):
    from download.models import Download

    Download.objects.create(
        id="queued", channel_id="c", status="pending", video_type="videos"
    )
    Download.objects.create(
        id="failed",
        channel_id="c",
        status="pending",
        video_type="videos",
        metadata={"message": "Video unavailable"},
    )
    rolling = RollingWindow("c", {"subscriptions": {"channel_size": 50}})
    assert rolling.pending_downloads() == ({"queued"}, 1)


def _archive(channel):
    from video.models import Video

    for pk in ("new", "old"):
        Video.objects.create(id=pk, channel=channel, video_type="videos")


def _reconcile_all():
    from download.src.rolling_window import reconcile_windows

    with patch(
        f"{MODULE}.get_last_channel_videos", return_value=[{"id": "new"}]
    ) as fetch, patch(f"{MODULE}.delete_and_ignore") as remove:
        reconcile_windows({"subscriptions": {"channel_size": 50}})
    return fetch, remove


def test_window_of_a_subscribed_channel_deletes(subscribed):
    _archive(subscribed)
    _, remove = _reconcile_all()
    ((stale,),) = [call.args for call in remove.call_args_list]
    assert [video["youtube_id"] for video in stale] == ["old"]


def test_unsubscribed_channel_keeps_its_videos_and_its_window(subscribed):
    _archive(subscribed)
    subscribed.subscribed = False
    subscribed.save()
    fetch, remove = _reconcile_all()
    fetch.assert_not_called()
    remove.assert_not_called()
    # A caller holding entries of an earlier lookup deletes nothing either.
    with patch(f"{MODULE}.delete_and_ignore") as remove:
        RollingWindow("c", {"subscriptions": {"channel_size": 50}}).reconcile(
            [{"id": "new"}], fetched_limit=2
        )
    remove.assert_not_called()
    subscribed.refresh_from_db()
    assert subscribed.overrides == {"rolling_window_size": 2}


@pytest.mark.parametrize("reused", [True, False])
def test_unsubscribe_during_cleanup_deletes_nothing(
    subscribed, monkeypatch, capsys, reused
):
    from channel.models import Channel

    _archive(subscribed)
    rolling = RollingWindow("c", {"subscriptions": {"channel_size": 50}})

    def unsubscribe(*args):
        Channel.objects.filter(pk="c").update(subscribed=False)
        return set()

    monkeypatch.setattr(rolling, "pinned", unsubscribe)
    with patch(
        f"{MODULE}.get_last_channel_videos", return_value=[{"id": "new"}]
    ), patch(f"{MODULE}.delete_and_ignore") as remove:
        if reused:
            rolling.reconcile([{"id": "new"}], fetched_limit=2)
        else:
            rolling.reconcile()
    remove.assert_not_called()
    assert "deleted=0" in capsys.readouterr().out
