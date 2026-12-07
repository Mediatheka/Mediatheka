"""Write django-written.mp4 with Django's own archive tag writer.

The rescan test reads this file to prove the new server indexes archives
Django wrote. It tags a tiny generated MP4 with
video.src.archive_metadata.write_archive_tags exactly as a Django download
does, and adds a channel icon atom as older archives carry, which
IndexFromEmbed restores into the cache.

DJANGO_SETTINGS_MODULE=config.settings PYTHONPATH=backend \
	python make_django_fixture.py <output.mp4>
"""

import os
import subprocess
import sys
import tempfile

import django

django.setup()

from mutagen.mp4 import MP4, MP4FreeForm  # noqa: E402
from video.src.archive_metadata import (  # noqa: E402
	read_archive_cover,
	write_archive_tags,
)

CHANNEL = "UCdjangowrittenfixture01"
VIDEO = {
	"youtube_id": "djWritten01",
	"title": " Django tést title ",
	"description": "Written by Django\nsecond line ✓",
	"published": "2024-02-29",
	"date_downloaded": 1767225600,
	"tags": ["django", "fixture"],
	"category": ["Education"],
	"vid_type": "videos",
	"channel": {"channel_id": CHANNEL, "channel_name": "Django Channel"},
}
SOURCE = {
	"timestamp": 1709164800,
	"channel": "Django Channel ✓",
	"uploader_id": "@djangochannel",
	"format_id": "18",
	"language": "de",
}


def ffmpeg(*args):
	subprocess.run(["ffmpeg", "-v", "error", "-y", *args], check=True)


def main(output):
	with tempfile.TemporaryDirectory() as folder:
		media = os.path.join(folder, "media.mp4")
		cover = os.path.join(folder, "cover.jpg")
		icon = os.path.join(folder, "icon.png")
		ffmpeg(
			"-f", "lavfi", "-i", "testsrc=size=64x36:rate=10",
			"-f", "lavfi", "-i", "sine=frequency=440",
			"-t", "1", "-c:v", "libx264", "-pix_fmt", "yuv420p",
			"-c:a", "aac", "-b:a", "16k", "-shortest", media,
		)
		ffmpeg("-f", "lavfi", "-i", "testsrc=size=64x36", "-frames:v", "1", cover)
		ffmpeg("-f", "lavfi", "-i", "color=red:size=32x32", "-frames:v", "1", icon)
		write_archive_tags(
			media,
			VIDEO,
			SOURCE,
			ytdlp_version="2026.08.19",
			cover=read_archive_cover(cover, require_real_cover=False),
		)
		tagged = MP4(media)
		with open(icon, "rb") as image:
			tagged["----:media.archive:channel_icon"] = [MP4FreeForm(image.read())]
		tagged.save(media)
		os.replace(media, output)


if __name__ == "__main__":
	main(sys.argv[1])
