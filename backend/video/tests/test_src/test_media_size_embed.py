"""Repair stored media sizes against archived files."""

import pytest
from channel.models import Channel
from common.src.domain import save_video
from common.src.env_settings import EnvironmentSettings
from django.core.management import call_command
from video.models import Video

pytestmark = pytest.mark.django_db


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

    call_command("sync_media_size")

    assert capsys.readouterr().out.strip() == "checked 4, fixed 1, missing 2"
    sizes = dict(Video.objects.values_list("id", "media_size"))
    assert sizes == {"a": 5, "b": 3, "gone": 9, "nourl": 7}
    assert (tmp_path / "a.mp4").read_bytes() == b"12345"
