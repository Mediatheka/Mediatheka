"""Embedding rewrites the MP4, so stored media_size must follow the file."""

import os
import struct

import pytest
from channel.models import Channel
from common.src.domain import save_video
from common.src.env_settings import EnvironmentSettings
from django.core.management import call_command
from download.src.thumbnails import ThumbManager
from video.models import Video
from video.src.index import YoutubeVideo

pytestmark = pytest.mark.django_db


def _box(kind, body=b""):
    return struct.pack(">I4s", 8 + len(body), kind) + body


@pytest.mark.parametrize("mode", ["simple", True])
def test_embed_updates_stored_media_size(tmp_path, monkeypatch, mode):
    media, cache = tmp_path / "media", tmp_path / "cache"
    for target in (EnvironmentSettings, ThumbManager):
        monkeypatch.setattr(target, "MEDIA_DIR", str(media))
        monkeypatch.setattr(target, "CACHE_DIR", str(cache))
    (media / "chan").mkdir(parents=True)
    (cache / "videos" / "v").mkdir(parents=True)
    mp4 = media / "chan" / "vid.mp4"
    mp4.write_bytes(_box(b"ftyp", b"isom\0\0\0\0isom") + _box(b"moov"))
    (cache / "videos" / "v" / "vid.jpg").write_bytes(b"jpeg" * 100)

    channel = Channel.objects.create(id="chan", name="Channel")
    stale = mp4.stat().st_size
    save_video(
        {
            "youtube_id": "vid",
            "channel": {"channel_id": channel.pk, "channel_name": "Channel"},
            "title": "Title",
            "description": "Description",
            "media_url": "chan/vid.mp4",
            "media_size": stale,
        }
    )

    video = YoutubeVideo("vid")
    video.config = {"downloads": {"add_metadata": mode}}
    video.get_from_db()
    video.embed_metadata(from_download=True)

    assert os.path.getsize(mp4) > stale
    assert Video.objects.get(pk="vid").media_size == os.path.getsize(mp4)
    assert video.json_data["media_size"] == os.path.getsize(mp4)


def test_sync_command_fixes_only_stale_rows(tmp_path, monkeypatch, capsys):
    monkeypatch.setattr(EnvironmentSettings, "MEDIA_DIR", str(tmp_path))
    channel = Channel.objects.create(id="chan", name="Channel")
    (tmp_path / "a.mp4").write_bytes(b"12345")
    (tmp_path / "b.mp4").write_bytes(b"123")
    for key, size in (("a", 1), ("b", 3), ("gone", 9), ("nourl", 7)):
        save_video(
            {
                "youtube_id": key,
                "channel": {"channel_id": channel.pk, "channel_name": "C"},
                "media_url": "" if key == "nourl" else f"{key}.mp4",
                "media_size": size,
            }
        )

    call_command("ta_sync_media_size")

    assert capsys.readouterr().out.strip() == "checked 4, fixed 1, missing 2"
    sizes = dict(Video.objects.values_list("id", "media_size"))
    assert sizes == {"a": 5, "b": 3, "gone": 9, "nourl": 7}
    assert (tmp_path / "a.mp4").read_bytes() == b"12345"
