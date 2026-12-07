"""Quality presets of the settings page select what their labels promise.

Runs the preset strings through the yt-dlp of docker_assets/server-requirements.txt;
frontend/tests/new-download-format.mjs checks that the UI produces these strings.
"""

from yt_dlp import YoutubeDL

ANY_1080 = (
    "(bv[aspect_ratio>=1][width<=1920][height<=1080]/bv[aspect_ra"
    "tio<1][width<=1080][height<=1920]/wv)+ba/b"
)
H264_1080 = (
    "(bv[vcodec^=avc1][aspect_ratio>=1][width<=1920][height<=1080"
    "]/bv[vcodec^=avc1][aspect_ratio<1][width<=1080][height<=1920"
    "]/bv[aspect_ratio>=1][width<=1920][height<=1080]/bv[aspect_r"
    "atio<1][width<=1080][height<=1920]/wv)+(ba[acodec^=mp4a][abr"
    "<=135]/ba[acodec^=mp4a]/ba[abr<=135]/ba)/b"
)
AUDIO_64 = "bv+(ba[abr<=80]/ba)/b"

SIZES = [(640, 360), (1280, 720), (1920, 1080), (2560, 1440), (3840, 2160)]
PORTRAIT = [(height, width) for width, height in SIZES]
WIDE = [(1280, 536), (1920, 800), (2560, 1066), (3840, 1600)]


def video(width, height, codec):
    return {
        "format_id": f"{codec}-{width}x{height}",
        "url": "https://example.com/video",
        "ext": "mp4",
        "width": width,
        "height": height,
        "vcodec": codec,
        "acodec": "none",
        "tbr": width * height / 1000,
    }


def audio(codec, abr, language="en", preference=10):
    return {
        "format_id": f"{codec}-{language}-{abr}",
        "url": "https://example.com/audio",
        "ext": "m4a",
        "vcodec": "none",
        "acodec": codec,
        "abr": abr,
        "tbr": abr,
        "language": language,
        "language_preference": preference,
    }


AUDIO = [
    audio("mp4a.40.2", 130),
    audio("opus", 70),
    audio("opus", 160),
    audio("opus", 160, "de", -1),
]


def select(selector, formats):
    downloader = YoutubeDL(
        {"quiet": True, "no_warnings": True, "format": selector}
    )
    info = {
        "id": "x",
        "title": "x",
        "extractor": "test",
        "extractor_key": "Test",
        "webpage_url": "https://example.com",
        "formats": formats,
    }
    return downloader.process_video_result(info, download=False)["format_id"]


def test_resolution_box():
    for sizes, expected in [
        (SIZES, "vp9-1920x1080"),
        (PORTRAIT, "vp9-1080x1920"),
        (WIDE, "vp9-1920x800"),
        ([(640, 360)], "vp9-640x360"),
        ([(2560, 1440), (3840, 2160)], "vp9-2560x1440"),
    ]:
        formats = [video(*size, "vp9") for size in sizes] + AUDIO
        assert select(ANY_1080, formats) == f"{expected}+opus-en-160"


def test_codecs_preferred_then_replaced():
    vp9 = [video(*size, "vp9") for size in SIZES]
    avc = [video(*size, "avc1.64") for size in SIZES[:2]]
    assert (
        select(H264_1080, vp9 + avc + AUDIO)
        == "avc1.64-1280x720+mp4a.40.2-en-130"
    )
    assert select(H264_1080, vp9 + AUDIO) == "vp9-1920x1080+mp4a.40.2-en-130"
    opus = [item for item in AUDIO if item["acodec"] == "opus"]
    assert select(H264_1080, vp9 + opus) == "vp9-1920x1080+opus-en-70"


def test_audio_limit():
    formats = [video(*SIZES[-1], "vp9")] + AUDIO
    assert select(AUDIO_64, formats) == "vp9-3840x2160+opus-en-70"


def test_single_file_fallback():
    combined = video(640, 360, "avc1.42") | {"acodec": "mp4a.40.2"}
    assert select(H264_1080, [combined]) == combined["format_id"]


if __name__ == "__main__":
    test_resolution_box()
    test_codecs_preferred_then_replaced()
    test_audio_limit()
    test_single_file_fallback()
    print("format presets select what their labels promise")
