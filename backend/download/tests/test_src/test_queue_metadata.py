"""Metadata lookup pacing when adding videos to the download queue."""

from unittest.mock import call, patch

import pytest
import yt_dlp
from appsettings.src.config import AppConfig
from common.src.urlparser import Parser
from download.src.queue import PendingList
from download.src.yt_dlp_base import CookieHandler, YtWrap
from yt_dlp.utils import DownloadError


@pytest.mark.django_db
def test_each_metadata_lookup_is_followed_by_a_pause():
    pending = PendingList(youtube_ids=[])
    pending.all_channels = []
    events = []

    def extract(url):
        events.append(call.lookup(url))
        return responses[url]

    responses = {
        "failed00001": (None, "Video unavailable"),
        "failed00002": (None, "Video unavailable"),
        "partial0001": ({"id": "partial0001"}, None),
        "success0001": (
            {
                "id": "success0001",
                "title": "Available video",
                "channel": "Channel",
                "channel_id": "channel",
                "width": 1920,
                "height": 1080,
            },
            None,
        ),
    }

    with (
        patch("common.src.index_generic.YtWrap") as wrapper,
        patch("download.src.queue.rand_sleep") as pause,
        patch("download.src.queue.ThumbManager"),
    ):
        wrapper.return_value.extract.side_effect = lambda url: extract(
            url.rsplit("=", 1)[-1]
        )
        pause.side_effect = lambda config: events.append(call.pause(config))
        results = [pending._parse_video(vid, None) for vid in responses]

    assert results[:3] == [None, None, None]
    assert results[3]["youtube_id"] == "success0001"
    assert events == [
        event
        for vid in responses
        for event in (call.lookup(vid), call.pause(pending.config))
    ]


@pytest.mark.django_db
@pytest.mark.parametrize("failure", ["bot", "cookie", "unavailable"])
def test_explicit_lookup_pauses_only_when_a_request_was_made(failure):
    if failure == "cookie":
        CookieHandler(AppConfig().config).set_cookie(
            "malformed local cookie\n"
        )
    pending = PendingList(youtube_ids=Parser("abcdefghijk").parse())
    with (
        patch.object(yt_dlp.YoutubeDL, "extract_info") as extract,
        patch("download.src.yt_dlp_base.rand_sleep") as wrapper_pause,
        patch("download.src.queue.rand_sleep") as queue_pause,
    ):
        if failure == "bot":
            extract.side_effect = DownloadError("Confirm you're not a bot")
            with pytest.raises(ConnectionError, match=YtWrap.BOT_ERROR_LOG):
                pending.parse_url_list()
            wrapper_pause.assert_called_once_with(pending.config)
            queue_pause.assert_not_called()
        else:
            extract.side_effect = DownloadError("Video unavailable")
            assert pending.parse_url_list() == 0
            wrapper_pause.assert_not_called()
            assert queue_pause.call_count == (failure == "unavailable")
        assert extract.call_count == (failure != "cookie")
