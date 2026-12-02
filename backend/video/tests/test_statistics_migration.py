"""Verify removal against a populated historical PostgreSQL schema."""

import json

import pytest
from django.db import connection
from django.db.migrations.executor import MigrationExecutor

BEFORE = ("video", "0010_remove_stored_sponsorblock")
AFTER = ("video", "0012_remove_upstream_statistics_columns")


def _migrate(targets):
    return MigrationExecutor(connection).migrate(targets).apps


def _video_columns():
    with connection.cursor() as cursor:
        return {
            column.name
            for column in connection.introspection.get_table_description(
                cursor, "video_video"
            )
        }


def _model(apps, name):
    app, model = name.split(".")
    return apps.get_model(app, model)


@pytest.mark.django_db(transaction=True)
def test_remove_upstream_statistics_preserves_personal_and_archive_data():
    head = MigrationExecutor(connection).loader.graph.leaf_nodes()
    before = [node for node in head if node[0] != "video"] + [BEFORE]
    old = _migrate(before)
    counts = {"view_count": 123, "like_count": 4}
    personal = {"duration_str": "1m", "play_count": 2}
    progress = json.dumps({"youtube_id": "video", "position": 23})
    try:
        assert counts.keys() <= _video_columns()
        channel = _model(old, "channel.Channel").objects.create(
            id="channel",
            subscribed=True,
            metadata={"channel_subs": 250, "channel_tabs": ["videos"]},
        )
        video = _model(old, "video.Video").objects.create(
            id="video",
            channel=channel,
            title="Archived title",
            duration=60,
            **counts,
            metadata={"stats": counts, "player": personal | counts},
        )
        accounts = _model(old, "user.Account").objects
        settings = _model(old, "user.UserSettings").objects
        for sort_by in ("views", "likes", "duration"):
            settings.create(
                account=accounts.create(name=sort_by),
                values={
                    "sort_by": sort_by,
                    "sort_order": "asc",
                    "page_size": 15,
                },
            )
        owner = accounts.get(name="views")
        _model(old, "video.VideoWatch").objects.create(
            account=owner, video=video, watched_at=123
        )
        _model(old, "channel.ChannelFollow").objects.create(
            account=owner, channel=channel
        )
        playlist = _model(old, "playlist.Playlist").objects.create(
            id="list", playlist_type="custom"
        )
        _model(old, "playlist.PlaylistEntry").objects.create(
            playlist=playlist, video_id=video.pk, position=0
        )
        _model(old, "common.RuntimeValue").objects.create(
            key=f"{owner.pk}:progress:video", value=progress
        )
        _model(old, "common.QueueEntry").objects.create(
            queue="download:pending", value="queued-video", position=1
        )
        _model(old, "download.Download").objects.create(
            id="queued-video",
            channel_id=channel.pk,
            metadata={
                "channel_subs": 250,
                "stats": counts,
                **counts,
                "auto_start": True,
            },
        )

        new = _migrate([node for node in before if node != BEFORE] + [AFTER])
        assert counts.keys().isdisjoint(_video_columns())
        video = _model(new, "video.Video").objects.get(pk="video")
        assert (video.title, video.duration) == ("Archived title", 60)
        assert video.metadata == {"player": personal}
        assert video.channel.metadata == {"channel_tabs": ["videos"]}
        assert video.channel.subscribed
        settings = _model(new, "user.UserSettings").objects
        for account, sort, order in (
            ("views", "published", "desc"),
            ("likes", "published", "desc"),
            ("duration", "duration", "asc"),
        ):
            assert settings.get(account__name=account).values == {
                "sort_by": sort,
                "sort_order": order,
                "page_size": 15,
            }
        assert _model(new, "video.VideoWatch").objects.get().watched_at == 123
        assert (
            _model(new, "channel.ChannelFollow").objects.get().account_id
            == owner.pk
        )
        assert (
            _model(new, "playlist.PlaylistEntry").objects.get().video_id
            == video.pk
        )
        assert (
            _model(new, "common.RuntimeValue").objects.get().value == progress
        )
        entry = _model(new, "common.QueueEntry").objects.get()
        assert (entry.queue, entry.value, entry.position) == (
            "download:pending",
            "queued-video",
            1,
        )
        assert _model(new, "download.Download").objects.get().metadata == {
            "auto_start": True
        }

        restored = _migrate(before)
        assert counts.keys() <= _video_columns()
        video = _model(restored, "video.Video").objects.get(pk="video")
        assert (video.view_count, video.like_count) == (0, 0)
        assert video.metadata == {"player": personal}
    finally:
        _migrate(head)
