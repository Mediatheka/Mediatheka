"""Exercise the real dispatcher, PostgreSQL state and queue without YouTube."""

from datetime import datetime, timedelta, timezone
from unittest.mock import Mock

import pytest
from appsettings.src.config import AppConfig
from channel.models import Channel
from download.models import Download
from download.src.subscriptions import SubscriptionScanner
from task.models import CustomPeriodicTask, JobState
from task.src.schedule import dispatch_schedules

pytestmark = pytest.mark.django_db
NOW = datetime(2026, 1, 5, 11, 15, tzinfo=timezone.utc)


@pytest.fixture
def remote(monkeypatch):
    class ChannelMetadata:
        def __init__(self, channel_id):
            self.json_data = {
                "channel_name": channel_id,
                "channel_id": channel_id,
            }

        def build_json(self, upload):
            assert not upload

    class VideoMetadata:
        error = None

        def __init__(self, youtube_id):
            self.youtube_meta = {
                "id": youtube_id,
                "title": youtube_id,
                "channel": youtube_id.removesuffix("00000001"),
                "channel_id": youtube_id.removesuffix("00000001"),
                "duration": 60,
            }

        def get_from_youtube(self):
            """metadata is already complete"""

    def extract(url):
        channel = url.split("/")[-2]
        if channel == "broken":
            return None, "unavailable"
        return {
            "entries": [
                {
                    "id": f"{channel}00000001",
                    "title": channel,
                    "duration": 60,
                    "upload_date": "20260105",
                }
            ]
        }, None

    fetch = Mock(side_effect=extract)
    monkeypatch.setattr("channel.src.remote_query.YtWrap.extract", fetch)
    monkeypatch.setattr("download.src.queue.YoutubeChannel", ChannelMetadata)
    monkeypatch.setattr("download.src.queue.rand_sleep", Mock())
    monkeypatch.setattr("channel.src.index.rand_sleep", Mock())
    monkeypatch.setattr("download.src.queue.is_shorts", lambda _: False)
    monkeypatch.setattr("download.src.queue.YoutubeVideo", VideoMetadata)
    monkeypatch.setattr("download.src.queue.ThumbManager", Mock())
    AppConfig().update_config({"subscriptions": {"auto_start": True}})
    return fetch


def test_adaptive_scan_persists_and_rediscovers_without_double_queue(
    remote, monkeypatch
):
    clock = Mock(return_value=NOW)
    monkeypatch.setattr("download.src.subscriptions.timezone.now", clock)
    for name, subscribed, due in (
        ("new", True, None),
        ("later", True, NOW + timedelta(hours=2)),
        ("left", False, None),
        ("broken", True, None),
    ):
        Channel.objects.create(
            pk=name,
            name=name,
            subscribed=subscribed,
            next_subscription_check=due,
            metadata={"channel_tabs": ["videos"]},
        )

    assert SubscriptionScanner().scan(automatic="channels") == 1
    assert {call.args[0].split("/")[-2] for call in remote.call_args_list} == {
        "new",
        "broken",
    }
    channel = Channel.objects.get(pk="new")
    assert NOW < channel.next_subscription_check <= NOW + timedelta(hours=6)
    assert channel.subscription_schedule["discovered"] == {
        "new00000001": "2026-01-05"
    }
    broken = Channel.objects.get(pk="broken")
    assert broken.subscription_schedule["outcome"] == "error"
    assert broken.next_subscription_check == NOW + timedelta(hours=1)
    from common.src.runtime import RuntimeStore

    observations = RuntimeStore().list_items("channel-check-observation:*")
    assert {row["outcome"] for row in observations} == {"failed", "success"}
    assert (
        next(row for row in observations if row["outcome"] == "failed")[
            "reason"
        ]
        == "unavailable"
    )
    assert Download.objects.count() == 1
    assert Download.objects.get().metadata["auto_start"] is True

    remote.reset_mock()
    assert SubscriptionScanner().scan(automatic="channels") == 0
    remote.assert_not_called()

    clock.return_value = channel.next_subscription_check
    Channel.objects.filter(pk__in=["broken", "later"]).update(subscribed=False)
    assert SubscriptionScanner().scan(automatic="channels") == 0
    remote.assert_called_once()
    channel.refresh_from_db()
    assert channel.subscription_schedule["discovered"] == {}
    assert Download.objects.count() == 1


@pytest.mark.parametrize(
    "case,expected",
    [
        (
            "disabled",
            {"outcome": "skipped", "reason": "no_enabled_video_types"},
        ),
        (
            "no_tabs",
            {"outcome": "skipped", "reason": "no_enabled_video_types"},
        ),
        ("empty", {"outcome": "empty"}),
        (
            "listing",
            {"outcome": "failed", "stage": "listing", "reason": "rate_limit"},
        ),
        (
            "channel_details",
            {
                "outcome": "failed",
                "stage": "channel_details",
                "reason": "network",
            },
        ),
        (
            "video_details",
            {
                "outcome": "failed",
                "stage": "video_details",
                "reason": "network",
            },
        ),
    ],
)
@pytest.mark.parametrize("policy", ["auto", "0 12 *"])
def test_channel_check_result_readback(
    remote, monkeypatch, case, expected, policy
):
    from django.db import connection
    from rest_framework.test import APIClient
    from user.models import Account

    monkeypatch.setattr("download.src.subscriptions.timezone.now", lambda: NOW)
    Channel.objects.create(
        pk="fixture",
        subscribed=True,
        check_policy=policy,
        next_subscription_check=NOW,
        metadata={"channel_tabs": [] if case == "no_tabs" else ["videos"]},
        overrides=(
            {"subscriptions_channel_size": 0} if case == "disabled" else {}
        ),
    )
    if case in ("empty", "no_tabs"):
        remote.return_value = {"entries": []}, None
        remote.side_effect = None
    elif case == "listing":
        remote.return_value = (
            None,
            "HTTP Error 429 https://example.com/?secret=hidden",
        )
        remote.side_effect = None
    elif case in {"channel_details", "video_details"}:
        module = (
            "YoutubeChannel" if case == "channel_details" else "YoutubeVideo"
        )
        handler = Mock(
            error="connection failed https://example.com/?secret=hidden"
        )
        handler.build_json.side_effect = ValueError("secret=hidden")
        handler.youtube_meta = None
        monkeypatch.setattr(
            f"download.src.queue.{module}", Mock(return_value=handler)
        )

    assert SubscriptionScanner().scan(automatic="channels") == 0
    # A channel without tabs looks up each of them once.
    calls = {"disabled": 0, "no_tabs": 3}
    assert remote.call_count == calls.get(case, 1)
    assert connection.vendor == "postgresql"
    persisted = Channel.objects.get(pk="fixture").subscription_schedule
    assert persisted["last_check"] == expected
    if expected["outcome"] == "skipped" and policy == "auto":
        assert persisted["outcome"] == "skipped"
    client = APIClient()
    client.force_authenticate(
        Account.objects.create_superuser("admin", "test")
    )
    response = client.get("/api/channel/fixture/schedule/")
    assert response.status_code == 200
    assert response.data["last_check"] == expected
    assert b"secret=hidden" not in response.content


@pytest.mark.parametrize("earlier_rate_limit", [False, True])
def test_video_connection_error_aborts_other_videos_and_tabs(
    remote,
    monkeypatch,
    earlier_rate_limit,
):
    monkeypatch.setattr("download.src.subscriptions.timezone.now", lambda: NOW)
    AppConfig().update_config(
        {
            "subscriptions": {
                "shorts_channel_size": 5,
            }
        }
    )
    remote.side_effect = None
    remote.return_value = {
        "entries": [{"id": "first"}, {"id": "second"}]
    }, None
    if earlier_rate_limit:
        remote.side_effect = [(None, "HTTP Error 429"), remote.return_value]
    video = Mock()
    video.get_from_youtube.side_effect = ConnectionError(
        "network: secret=hidden"
    )
    monkeypatch.setattr(
        "download.src.queue.YoutubeVideo", Mock(return_value=video)
    )
    channel = Channel.objects.create(
        pk="fixture",
        subscribed=True,
        metadata={"channel_tabs": ["videos", "shorts"]},
    )

    assert SubscriptionScanner().scan(automatic="channels") == 0
    video.get_from_youtube.assert_called_once()
    assert remote.call_count == (2 if earlier_rate_limit else 1)
    channel.refresh_from_db()
    expected = (
        {"stage": "listing", "reason": "rate_limit"}
        if earlier_rate_limit
        else {"stage": "video_details", "reason": "network"}
    )
    assert channel.subscription_schedule["last_check"] == {
        "outcome": "failed",
        **expected,
    }
    from common.src.runtime import RuntimeStore

    (observation,) = RuntimeStore().list_items("channel-check-observation:*")
    assert {key: observation[key] for key in expected} == expected


@pytest.mark.parametrize(
    "kind", ["string", "mapping", "integer", "list", "lazy", "paged"]
)
def test_strict_listing_validates_container(remote, monkeypatch, kind):
    from yt_dlp.utils import LazyList, OnDemandPagedList

    monkeypatch.setattr("download.src.subscriptions.timezone.now", lambda: NOW)
    containers = {
        "string": "",
        "mapping": {},
        "integer": 7,
        "list": [],
        "lazy": LazyList(iter(())),
        "paged": OnDemandPagedList(lambda _: [], 1),
    }
    remote.side_effect = None
    remote.return_value = {"entries": containers[kind]}, None
    channel = Channel.objects.create(
        pk="fixture",
        subscribed=True,
        metadata={"channel_tabs": ["videos"]},
    )

    assert SubscriptionScanner().scan(automatic="channels") == 0
    channel.refresh_from_db()
    assert channel.subscription_schedule["last_check"] == (
        {"outcome": "failed", "stage": "listing", "reason": "incomplete"}
        if kind in {"string", "mapping", "integer"}
        else {"outcome": "empty"}
    )


def test_manual_and_cron_playlist_scans_keep_existing_boundaries(
    remote, monkeypatch
):
    Channel.objects.create(
        pk="later",
        subscribed=True,
        next_subscription_check=NOW + timedelta(hours=2),
        metadata={"channel_tabs": ["videos"]},
    )
    playlist = Mock(return_value=2)
    monkeypatch.setattr(
        "download.src.subscriptions.PlaylistSubscription.find_missing",
        playlist,
    )
    task = Mock()
    task.is_stopped.return_value = False
    scanner = SubscriptionScanner(task)
    assert scanner.scan(automatic="playlists") == 2
    remote.assert_not_called()
    assert scanner.scan() == 3
    remote.assert_called_once()
    assert playlist.call_count == 2
    assert Channel.objects.get().next_subscription_check == NOW + timedelta(
        hours=2
    )


def test_minute_dispatch_deduplicates_and_keeps_playlist_cron():
    Channel.objects.create(pk="new", subscribed=True)
    cron = CustomPeriodicTask.objects.create(
        name="update_subscribed", schedule="* * *", task_config={}
    )
    dispatch_schedules(int(NOW.timestamp()))
    dispatch_schedules(int(NOW.timestamp()))
    cron.refresh_from_db()
    assert cron.last_run_at == NOW
    from django.db import connection

    with connection.cursor() as cursor:
        cursor.execute(
            "SELECT args->'kwargs'->>'automatic' FROM procrastinate_jobs "
            "WHERE lock = %s ORDER BY id",
            ["task:update_subscribed"],
        )
        jobs = [row[0] for row in cursor.fetchall()]
    assert jobs == ["channels", "playlists"]
    assert (
        JobState.objects.filter(
            name="update_subscribed", status="PENDING"
        ).count()
        == 2
    )


@pytest.mark.parametrize(
    "error,outcome,hours",
    [("network timed out", "error", 1), ("private video", "surprise", 6)],
)
def test_full_extraction_failure_vs_expected_skip(
    remote, monkeypatch, error, outcome, hours
):
    monkeypatch.setattr("download.src.subscriptions.timezone.now", lambda: NOW)
    video = Mock(youtube_meta=None, error=error)
    monkeypatch.setattr(
        "download.src.queue.YoutubeVideo", Mock(return_value=video)
    )
    channel = Channel.objects.create(
        pk="new", subscribed=True, metadata={"channel_tabs": ["videos"]}
    )
    assert SubscriptionScanner().scan(automatic="channels") == 0
    video.get_from_youtube.assert_called_once()
    channel.refresh_from_db()
    assert channel.subscription_schedule["outcome"] == outcome
    if outcome == "error":
        assert channel.next_subscription_check == NOW + timedelta(hours=hours)
    else:
        assert (
            NOW
            < channel.next_subscription_check
            <= NOW + timedelta(hours=hours)
        )
    assert not Download.objects.exists()


def test_stale_retention_coverage_never_prunes_or_refetches(monkeypatch):
    from download.src.rolling_window import RollingWindow
    from video.models import Video

    channel = Channel.objects.create(
        pk="new", subscribed=True, overrides={"rolling_window_size": 2}
    )
    Video.objects.create(pk="older", channel=channel)
    fetch, prune = Mock(), Mock()
    monkeypatch.setattr(
        "download.src.rolling_window.get_last_channel_videos", fetch
    )
    monkeypatch.setattr("download.src.rolling_window.delete_and_ignore", prune)
    RollingWindow("new", {"subscriptions": {"channel_size": 5}}).reconcile(
        [{"id": "newer"}], fetched_limit=1
    )
    fetch.assert_not_called()
    prune.assert_not_called()
    assert Video.objects.filter(pk="older").exists()

    rolling = RollingWindow("new", {"subscriptions": {"channel_size": 5}})

    def change_policy(*args):
        Channel.objects.filter(pk="new").update(
            overrides={"rolling_window_size": 3}
        )
        return set()

    monkeypatch.setattr(rolling, "pinned", change_policy)
    rolling.reconcile([{"id": "newer"}, {"id": "second"}], fetched_limit=2)
    fetch.assert_not_called()
    prune.assert_not_called()
    assert Video.objects.filter(pk="older").exists()


def test_archived_writer_precision_survives_mixed_history(monkeypatch):
    from common.src.domain import save_video

    monkeypatch.setattr("download.src.subscriptions.timezone.now", lambda: NOW)
    channel = Channel.objects.create(
        pk="new", subscribed=True, metadata={"channel_tabs": []}
    )
    for i in range(4):
        published = NOW.replace(hour=10, minute=0) - timedelta(days=7 * i)
        save_video(
            {
                "youtube_id": str(i),
                "channel": {"channel_id": channel.pk},
                "published": int(published.timestamp()),
            }
        )
    save_video(
        {
            "youtube_id": "date-only",
            "channel": {"channel_id": channel.pk},
            "published": "2026-01-04",
        }
    )
    monkeypatch.setattr(
        "download.src.subscriptions.YoutubeChannel.restore_tabs",
        lambda self: [],
    )
    SubscriptionScanner().scan(automatic="channels")
    channel.refresh_from_db()
    state = channel.subscription_schedule
    assert state["history"]["date-only"] == "2026-01-04"
    assert state["history"]["0"] == "2026-01-05T10:00:00+00:00"
    assert state["next_prediction"] == [1768208400, 1768215600, False]


@pytest.mark.parametrize("mode", ["channels", "playlists", None])
def test_subscription_scans_enqueue_auto_only_downloads(monkeypatch, mode):
    from task.tasks import update_subscribed

    scanner = Mock(auto_start=True)
    scanner.scan.return_value = 1
    monkeypatch.setattr(
        "task.tasks.SubscriptionScanner", Mock(return_value=scanner)
    )
    enqueue = Mock()
    monkeypatch.setattr("task.jobs.enqueue_task", enqueue)
    task = Mock(name="task")
    task.name, task.request.id = "update_subscribed", "123"
    update_subscribed(task, automatic=mode)
    enqueue.assert_called_once_with("download_pending", auto_only=True)


def test_channel_policy_persists_and_only_checks_due_channels(
    remote, monkeypatch
):
    from rest_framework.test import APIClient
    from user.models import Account

    clock = Mock(return_value=NOW)
    monkeypatch.setattr("download.src.subscriptions.timezone.now", clock)
    client = APIClient()
    client.force_authenticate(
        Account.objects.create_superuser("admin", "test")
    )
    for pk in ("global", "explicit", "disabled"):
        Channel.objects.create(
            pk=pk, subscribed=True, metadata={"channel_tabs": ["videos"]}
        )
    global_url = "/api/task/channel-checks/"
    explicit = "/api/channel/explicit/schedule/"
    disabled = "/api/channel/disabled/schedule/"

    assert client.get(global_url).data["schedule"] == "auto"
    assert client.get(explicit).data["schedule"] == "inherit"
    assert client.post(global_url, {"schedule": "0 12 *"}).status_code == 200
    assert client.post(explicit, {"schedule": "auto"}).status_code == 200
    assert client.post(disabled, {"schedule": "off"}).status_code == 200
    assert SubscriptionScanner().scan(automatic="channels") == 1
    assert remote.call_args.args[0].split("/")[-2] == "explicit"
    assert client.get(explicit).data["reason"] == "fallback"
    assert client.get(disabled).data["next_due"] is None
    assert client.get(disabled).data["source"] == "channel"

    clock.return_value = NOW.replace(hour=12, minute=0)
    remote.reset_mock()
    assert SubscriptionScanner().scan(automatic="channels") == 1
    assert remote.call_args.args[0].split("/")[-2] == "global"
    remote.reset_mock()
    assert SubscriptionScanner().scan(automatic="channels") == 0
    remote.assert_not_called()

    assert client.post(global_url, {"schedule": "off"}).status_code == 200
    assert client.get("/api/channel/global/schedule/").data["next_due"] is None
    assert client.get(explicit).data["effective"] == "auto"
    assert (
        client.post(explicit, {"schedule": "custom:0 13/2 1"}).status_code
        == 400
    )
    assert client.post(explicit, {"schedule": "0 13 1"}).status_code == 200
    assert client.get(explicit).data["next_due"] == "2026-01-05T13:00:00+00:00"
    clock.return_value = NOW.replace(hour=13, minute=0)
    SubscriptionScanner().scan(automatic="channels")
    assert remote.call_count == 1
    assert remote.call_args.args[0].split("/")[-2] == "explicit"
    assert client.get(explicit).data["next_due"] == "2026-01-12T13:00:00+00:00"
    assert client.post(explicit, {"schedule": "inherit"}).status_code == 200
    assert client.get(explicit).data["source"] == "global"
    assert client.get(explicit).data["effective"] == "off"
    assert Channel.objects.filter(subscribed=True).count() == 3
    remote.reset_mock()
    assert SubscriptionScanner().scan(automatic="channels") == 0
    remote.assert_not_called()
    task = Mock()
    task.is_stopped.return_value = False
    SubscriptionScanner(task).scan()
    assert {call.args[0].split("/")[-2] for call in remote.call_args_list} == {
        "global",
        "explicit",
        "disabled",
    }


@pytest.mark.django_db(transaction=True)
def test_upgraded_fallback_dispatch_survives_restart(remote, monkeypatch):
    import os
    import subprocess
    import sys
    from importlib import import_module

    from common.src.runtime import RuntimeStore
    from django.apps import apps
    from django.conf import settings
    from django.db import connection, connections
    from task.tests.test_src.test_worker_postgres import drain_worker

    module = import_module("channel.migrations.0014_stagger_fallback")
    monkeypatch.setattr(
        module, "datetime", Mock(wraps=datetime, now=lambda _: NOW)
    )
    clock = Mock(return_value=NOW)
    monkeypatch.setattr("download.src.subscriptions.timezone.now", clock)
    monkeypatch.setattr("task.src.notify.Notifications.send", Mock())
    AppConfig().update_config({"subscriptions": {"auto_start": False}})
    legacy_due = NOW + timedelta(hours=40)
    fallback = {"reason": "fallback", "next_at": int(legacy_due.timestamp())}
    for pk, policy, state in (
        ("legacy-a", "inherit", fallback),
        ("legacy-b", "auto", fallback),
        ("fixed", "0 12 *", fallback),
        ("off", "off", fallback),
        ("window", "auto", {"reason": "checkpoint"}),
        ("error", "auto", {"reason": "error_retry"}),
    ):
        Channel.objects.create(
            pk=pk,
            subscribed=True,
            check_policy=policy,
            next_subscription_check=legacy_due,
            subscription_schedule=state,
            metadata={"channel_tabs": ["videos"]},
        )
    with connection.schema_editor() as editor:
        module.stagger_fallback(apps, editor)
    connections.close_all()
    deadlines = dict(
        Channel.objects.values_list("pk", "next_subscription_check")
    )
    first, second = sorted((deadlines["legacy-a"], deadlines["legacy-b"]))
    assert NOW < first < second <= NOW + timedelta(hours=6)
    assert all(
        deadlines[pk] == legacy_due
        for pk in ("fixed", "off", "window", "error")
    )
    for channel in Channel.objects.filter(pk__in=["legacy-a", "legacy-b"]):
        assert channel.subscription_schedule["next_at"] == int(
            channel.next_subscription_check.timestamp()
        )

    database = connection.settings_dict
    env = os.environ | {
        f"POSTGRES_{key}": str(database[field])
        for key, field in (
            ("DB", "NAME"),
            ("HOST", "HOST"),
            ("PORT", "PORT"),
            ("USER", "USER"),
            ("PASSWORD", "PASSWORD"),
        )
    }
    env["DJANGO_SETTINGS_MODULE"] = "config.settings"
    env["PYTHONPATH"] = str(settings.BASE_DIR)
    for index, at in enumerate((NOW, first, second)):
        clock.return_value = at
        subprocess.run(
            [
                sys.executable,
                "-c",
                "import django, sys; django.setup(); "
                "from datetime import datetime, timezone; "
                "from django.utils import timezone as clock; "
                "from task.src.schedule import dispatch_schedules; "
                "stamp = int(sys.argv[1]); "
                "now = datetime.fromtimestamp(stamp, timezone.utc); "
                "clock.now = lambda: now;"
                " "
                "dispatch_schedules(stamp)",
                str(int(at.timestamp())),
            ],
            cwd=settings.BASE_DIR,
            env=env,
            check=True,
            timeout=15,
        )
        assert JobState.objects.count() == index
        if index:
            drain_worker()
    assert remote.call_count == 2
    assert JobState.objects.filter(status="SUCCESS").count() == 2
    observations = RuntimeStore().list_items("channel-check-observation:*")
    assert sorted(observations, key=lambda item: item["checked_at"]) == [
        {
            "checked_at": int(due.timestamp()),
            "outcome": "success",
            "delay_seconds": [],
            "date_only": 1,
            "unknown": 0,
            "unusable_exact": 0,
        }
        for due in (first, second)
    ]


@pytest.mark.django_db(transaction=True)
def test_committed_override_and_due_survive_worker_restart(
    remote, monkeypatch
):
    from channel.src.check_schedule import save_policy
    from django.db import connections
    from task.tests.test_src.test_worker_postgres import drain_worker

    clock = Mock(return_value=NOW)
    monkeypatch.setattr("download.src.subscriptions.timezone.now", clock)
    monkeypatch.setattr("task.src.notify.Notifications.send", Mock())
    for name in ("fixed", "off"):
        Channel.objects.create(
            pk=name, subscribed=True, metadata={"channel_tabs": ["videos"]}
        )
    save_policy("off")
    save_policy("0 12 *", "fixed")
    AppConfig().update_config({"subscriptions": {"auto_start": False}})
    clock.return_value = NOW.replace(hour=12, minute=0)
    dispatch_schedules(int(clock.return_value.timestamp()))
    drain_worker()
    assert remote.call_count == 1
    assert remote.call_args.args[0].split("/")[-2] == "fixed"
    assert JobState.objects.get().status == "SUCCESS"
    next_due = clock.return_value + timedelta(days=1)
    assert Channel.objects.get(pk="fixed").next_subscription_check == next_due

    # Tear down connections and the worker pool. A new scheduler invocation
    # and worker must read the committed override and due marker from PG.
    connections.close_all()
    remote.reset_mock()
    clock.return_value = next_due - timedelta(minutes=1)
    dispatch_schedules(int(clock.return_value.timestamp()))
    drain_worker()
    remote.assert_not_called()
    assert JobState.objects.count() == 1
    clock.return_value = next_due
    dispatch_schedules(int(next_due.timestamp()))
    drain_worker()
    assert remote.call_count == 1
    assert remote.call_args.args[0].split("/")[-2] == "fixed"
    assert JobState.objects.filter(status="SUCCESS").count() == 2


@pytest.mark.django_db(transaction=True)
@pytest.mark.parametrize("source", ["playlist", "download_cron", "manual"])
def test_download_jobs_do_not_contact_channels_outside_due_checks(
    remote, monkeypatch, source
):
    from channel.src.check_schedule import save_policy
    from common.src.runtime import RuntimeQueue
    from playlist.models import Playlist
    from task.jobs import enqueue_task
    from task.tests.test_src.test_worker_postgres import drain_worker

    for pk in ("off", "not-due"):
        Channel.objects.create(
            pk=pk, subscribed=True, overrides={"rolling_window_size": 1}
        )
    monkeypatch.setattr(
        "download.src.subscriptions.timezone.now", Mock(return_value=NOW)
    )
    save_policy("off")
    save_policy("0 12 *", "not-due")
    monkeypatch.setattr("task.src.notify.Notifications.send", Mock())

    # Simulate a successful transfer, but use real queue leasing, task
    # dispatch, playlist parsing and retention (including its fetch seam).
    def transfer(_downloader, video):
        Download.objects.filter(pk=video["youtube_id"]).delete()
        transferred.append(video["youtube_id"])
        return True

    transferred = []
    monkeypatch.setattr(
        "download.src.yt_dlp_handler.VideoDownloader._process_queued_video",
        transfer,
    )
    if source == "playlist":
        playlist = Mock()
        playlist.json_data = {
            "playlist_name": "Fixture playlist",
            "playlist_channel": "Fixture channel",
        }
        playlist.youtube_meta = {
            "channel": "Fixture channel",
            "channel_id": "off",
            "entries": [
                {
                    "id": "fixture-001",
                    "title": "Fixture",
                    "duration": 60,
                    "upload_date": "20260105",
                }
            ],
        }
        for module in ("queue", "yt_dlp_handler"):
            monkeypatch.setattr(
                f"download.src.{module}.YoutubePlaylist",
                Mock(return_value=playlist),
            )
        Playlist.objects.create(pk="fixture-playlist", subscribed=True)
        CustomPeriodicTask.objects.create(
            name="update_subscribed", schedule="15 11 *"
        )
    else:
        Download.objects.create(pk="fixture-001", channel_id="off")
        RuntimeQueue("download:pending").add("fixture-001")
        if source == "manual":
            enqueue_task("download_pending")
        else:
            CustomPeriodicTask.objects.create(
                name="download_pending", schedule="15 11 *"
            )
    if source != "manual":
        dispatch_schedules(int(NOW.timestamp()))
    drain_worker()
    assert transferred == ["fixture-001"]
    assert (
        JobState.objects.filter(
            name="download_pending", status="SUCCESS"
        ).count()
        == 1
    )
    if source == "manual":
        assert {
            call.args[0].split("/")[-2] for call in remote.call_args_list
        } == {"off", "not-due"}
    else:
        remote.assert_not_called()


@pytest.fixture
def videos_tab(remote):
    """Only the videos tab has entries."""
    extract = remote.side_effect

    def only_videos(url):
        return extract(url) if url.endswith("/videos") else ({}, None)

    remote.side_effect = only_videos
    return remote


@pytest.mark.parametrize("automatic", ["channels", None])
def test_imported_channel_gets_its_tabs_with_the_first_check(
    videos_tab, monkeypatch, automatic
):
    monkeypatch.setattr("download.src.subscriptions.timezone.now", lambda: NOW)
    monkeypatch.setattr(
        "download.src.subscriptions.PlaylistSubscription.find_missing",
        lambda self: 0,
    )
    # Channels restored from our own metadata block start without tabs.
    Channel.objects.create(
        pk="imported",
        subscribed=True,
        metadata={"channel_tabs": [], "kept": 1},
    )
    assert SubscriptionScanner().scan(automatic=automatic) == 1
    assert Channel.objects.get(pk="imported").metadata == {
        "channel_tabs": ["videos"],
        "kept": 1,
    }


def test_failed_tab_lookup_is_repeated_with_the_next_check(
    videos_tab, monkeypatch
):
    clock = Mock(return_value=NOW)
    monkeypatch.setattr("download.src.subscriptions.timezone.now", clock)
    Channel.objects.create(
        pk="imported", subscribed=True, metadata={"channel_tabs": []}
    )
    working = videos_tab.side_effect
    videos_tab.side_effect = ConnectionError("offline")
    assert SubscriptionScanner().scan(automatic="channels") == 0
    channel = Channel.objects.get(pk="imported")
    assert channel.metadata == {"channel_tabs": []}
    videos_tab.side_effect = working
    clock.return_value = channel.next_subscription_check
    assert SubscriptionScanner().scan(automatic="channels") == 1
