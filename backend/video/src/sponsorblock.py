"""Fetch SponsorBlock segments for an archived video's player."""

from sys import float_info

import requests
from django.conf import settings
from django.core.cache import cache

API_URL = "https://sponsor.ajay.app/api/skipSegments"
CATEGORIES = (
    "sponsor",
    "selfpromo",
    "interaction",
    "intro",
    "outro",
    "preview",
    "music_offtopic",
    "poi_highlight",
    "filler",
)
CACHE_TTL = 24 * 60 * 60
LOOKUP_TIMEOUT = 2


def _segment(entry):
    if not isinstance(entry, dict):
        return None
    category = entry.get("category")
    times = entry.get("segment")
    if (
        category not in CATEGORIES
        or not isinstance(times, list)
        or len(times) != 2
    ):
        return None
    start, end = times
    if type(start) not in (int, float) or type(end) not in (int, float):
        return None
    if not 0 <= start < end <= float_info.max:
        return None
    # Only sponsor categories ever auto-skip, regardless of upstream action.
    return {
        "actionType": "skip" if category == "sponsor" else "none",
        "segment": [start, end],
    }


def _fetch_segments(video_id):
    try:
        response = requests.get(
            API_URL,
            headers={"User-Agent": f"YouTube Archivar/{settings.APP_VERSION}"},
            params={"videoID": video_id, "category": CATEGORIES},
            timeout=LOOKUP_TIMEOUT,
            allow_redirects=False,
        )
        if response.status_code == 404:
            return {"has_unlocked": False, "segments": []}
        if response.status_code != 200:
            return None
        payload = response.json()
    except (requests.RequestException, ValueError):
        return None

    if not isinstance(payload, list):
        return None
    segments = []
    any_locked = False
    for entry in payload:
        if segment := _segment(entry):
            segments.append(segment)
            any_locked |= entry.get("locked") == 1
    if payload and not segments:
        return None
    return {
        "has_unlocked": bool(segments) and not any_locked,
        "segments": segments,
    }


def get_sponsorblock(video_id):
    """Share valid results for a day and allow transient failures to retry."""
    key = f"sponsorblock:playback:{video_id}"
    result = cache.get(key)
    if result is None:
        result = _fetch_segments(video_id)
        if result is not None:
            cache.set(key, result, timeout=CACHE_TTL)
    return result
