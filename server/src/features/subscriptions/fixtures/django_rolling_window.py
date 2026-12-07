"""Record what Django's rolling window does in rolling-window-scenario.json.

Builds the scenario's channels, videos, media files, playlists and queue rows,
runs download.src.rolling_window.reconcile_windows as a manual scan or a clean
download run does, with only yt-dlp replaced by the scenario's answers, and
writes rolling-window-expected.json beside this file: the outcome lines, the
lookups, and the videos, files, queue rows and playlist entries left. Needs an
empty disposable Django database and an empty APP_MEDIA_DIR; it removes the
scenario rows again afterwards.

DJANGO_SETTINGS_MODULE=config.settings PYTHONPATH=backend APP_MEDIA_DIR=<empty dir> python django_rolling_window.py
"""

import contextlib
import io
import json
import os
import sys
from datetime import datetime
from unittest.mock import patch

import django

django.setup()

from appsettings.src.config import AppConfig  # noqa: E402
from channel.models import Channel  # noqa: E402
from common.src.env_settings import EnvironmentSettings  # noqa: E402
from download.models import Download  # noqa: E402
from download.src.rolling_window import reconcile_windows  # noqa: E402
from playlist.models import Playlist, PlaylistEntry  # noqa: E402
from video.models import Video  # noqa: E402

HERE = os.path.dirname(os.path.abspath(__file__))
SCENARIO = json.load(open(os.path.join(HERE, "rolling-window-scenario.json")))
REQUESTS = []


def extract(self, url):
    REQUESTS.append(
        {"url": url, "playlist_items": self.obs_request.get("playlist_items")}
    )
    answer = SCENARIO["answers"].get(url)
    if answer is None:
        return None, f"ERROR: no recorded answer for {url}"
    if "error" in answer:
        return None, answer["error"]
    entries = [
        {
            "_type": "url",
            "id": video_id,
            "url": f"https://www.youtube.com/watch?v={video_id}",
            "title": f"Title {video_id}",
        }
        for video_id in answer["entries"]
    ]
    return {"_type": "playlist", "id": url, "entries": entries}, None


def build(media):
    for item in SCENARIO["channels"]:
        Channel.objects.create(
            id=item["id"],
            name=item["name"],
            subscribed=item["subscribed"],
            overrides=item["overrides"],
        )
    for item in SCENARIO["videos"]:
        media_url = f"{item['channel']}/{item['id']}.mp4"
        Video.objects.create(
            id=item["id"],
            channel_id=item["channel"],
            title=f"Title {item['id']}",
            published=(
                datetime.fromisoformat(item["published"])
                if item["published"]
                else None
            ),
            video_type=item["type"],
            duration=item.get("duration", 0),
            media_url=media_url,
            metadata=item["metadata"],
        )
        if item["file"]:
            os.makedirs(os.path.join(media, item["channel"]), exist_ok=True)
            with open(os.path.join(media, media_url), "w") as out:
                out.write(item["id"])
    for item in SCENARIO["playlists"]:
        playlist = Playlist.objects.create(
            id=item["id"],
            name=item["id"],
            channel_id="UCwindow",
            subscribed=item["subscribed"],
            playlist_type=item["type"],
        )
        for position, video_id in enumerate(item["entries"]):
            PlaylistEntry.objects.create(
                playlist=playlist,
                video_id=video_id,
                position=position,
                title=f"Title {video_id}",
            )
    for item in SCENARIO["downloads"]:
        Download.objects.create(
            id=item["id"],
            channel_id=item["channel_id"],
            title=f"Title {item['id']}",
            status=item["status"],
            video_type=item["video_type"],
            timestamp=item["timestamp"],
            metadata=item["metadata"],
        )


def snapshot(media, lines):
    known = {item["id"] for item in SCENARIO["downloads"]}
    files = sorted(
        os.path.relpath(os.path.join(root, name), media)
        for root, _, names in os.walk(media)
        for name in names
    )
    return {
        "lines": lines,
        "requests": REQUESTS,
        "videos": sorted(Video.objects.values_list("pk", flat=True)),
        "files": files,
        "downloads": [
            {
                "id": row.pk,
                "channel_id": row.channel_id,
                "title": row.title,
                "status": row.status,
                "video_type": row.video_type,
                "timestamp": row.timestamp if row.pk in known else "<now>",
                "metadata": row.metadata,
            }
            for row in Download.objects.order_by("pk")
        ],
        "entries": {
            playlist.pk: list(
                playlist.entries.order_by("position").values_list(
                    "video_id", flat=True
                )
            )
            for playlist in Playlist.objects.order_by("pk")
        },
    }


def clear():
    Download.objects.all().delete()
    Playlist.objects.all().delete()
    Video.objects.all().delete()
    Channel.objects.all().delete()


def main():
    media = EnvironmentSettings.MEDIA_DIR
    if os.listdir(media):
        sys.exit(f"{media} is not empty")
    if (
        Channel.objects.exists()
        or Video.objects.exists()
        or Download.objects.exists()
        or Playlist.objects.exists()
    ):
        sys.exit("the database is not empty")
    # The stored settings, as the scan and the download run pass them, with the scenario's page sizes.
    config = AppConfig().config
    config["subscriptions"] = {
        **config["subscriptions"],
        **SCENARIO["config"]["subscriptions"],
    }
    build(media)
    out = io.StringIO()
    try:
        with (
            patch("download.src.yt_dlp_base.YtWrap.extract", extract),
            contextlib.redirect_stdout(out),
        ):
            reconcile_windows(config)
        lines = [
            line for line in out.getvalue().splitlines() if "rolling" in line
        ]
        result = snapshot(media, lines)
    finally:
        clear()
    with open(os.path.join(HERE, "rolling-window-expected.json"), "w") as out:
        json.dump(result, out, indent="\t", ensure_ascii=False)
        out.write("\n")


main()
