"""Rate limits are stored in kB/s, yt-dlp expects bytes per second."""

from download.src.yt_dlp_handler import VideoDownloader


def build_obs(**downloads):
    handler = VideoDownloader.__new__(VideoDownloader)
    handler.obs = {}
    handler.config = {
        "downloads": {
            "format": None,
            "format_sort": None,
            "limit_speed": None,
            "throttledratelimit": None,
            **downloads,
        }
    }
    handler._build_obs_user()
    return handler.obs


def test_rates_use_si_units():
    obs = build_obs(limit_speed=2500, throttledratelimit=100)
    assert obs["ratelimit"] == 2_500_000
    assert obs["throttledratelimit"] == 100_000


def test_unset_rates_are_omitted():
    assert build_obs(limit_speed=0) == {}
