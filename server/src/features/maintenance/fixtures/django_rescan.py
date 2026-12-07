"""Run Django's filesystem rescan and print the index it leaves.

The rescan test compares this with the new server's rescan of a copy of the
same media folder. Runs Scanner(ignore_error=True) as task.tasks
rescan_filesystem does, on an emptied disposable Django database, with only
the outside world replaced: YtWrap.extract answers from answers.json and the
sleeps between YouTube requests do nothing.

APP_MEDIA_DIR=<media> APP_CACHE_DIR=<cache> DJANGO_SETTINGS_MODULE=config.settings \
	PYTHONPATH=backend python django_rescan.py <answers.json>
"""

import copy
import json
import os
import sys
from unittest.mock import patch

import django

django.setup()

from channel.models import Channel  # noqa: E402
from django.db import connection  # noqa: E402
from download.models import Download  # noqa: E402
from video.models import SubtitleFragment, Video, VideoWatch  # noqa: E402

ANSWERS = json.load(open(sys.argv[1]))


def extract(self, url):
	answer = ANSWERS.get(url)
	if answer is None:
		return None, f"ERROR: no recorded answer for {url}"
	if "error" in answer:
		return None, answer["error"]
	return copy.deepcopy(answer), None


def epoch(value):
	return None if value is None else int(value.timestamp())


def reset():
	name = connection.settings_dict["NAME"]
	if not name.startswith("disposable_"):
		raise SystemExit(f"refusing to empty {name}")
	Download.objects.all().delete()
	SubtitleFragment.objects.all().delete()
	VideoWatch.objects.all().delete()
	Video.objects.all().delete()
	Channel.objects.all().delete()


def snapshot(scanner):
	cache = os.environ["APP_CACHE_DIR"]
	files = sorted(
		os.path.relpath(os.path.join(root, name), cache)
		for root, _, names in os.walk(cache)
		for name in names
	)
	return {
		"message": scanner.build_message(),
		"channels": [
			{
				"id": row.id,
				"name": row.name,
				"description": row.description,
				"active": row.active,
				"subscribed": row.subscribed,
				"last_refresh": row.last_refresh,
				"overrides": row.overrides,
				"metadata": row.metadata,
			}
			for row in Channel.objects.order_by("pk")
		],
		"videos": [
			{
				"id": row.id,
				"channel_id": row.channel_id,
				"title": row.title,
				"description": row.description,
				"published": epoch(row.published),
				"downloaded_at": epoch(row.downloaded_at),
				"last_refresh": row.last_refresh,
				"video_type": row.video_type,
				"podcast": row.podcast,
				"active": row.active,
				"duration": row.duration,
				"media_url": row.media_url,
				"media_size": row.media_size,
				"tags": row.tags,
				"metadata": row.metadata,
			}
			for row in Video.objects.order_by("pk")
		],
		"fragments": [
			{
				"video_id": row.video_id,
				"language": row.language,
				"source": row.source,
				"position": row.position,
				"start": row.start,
				"end": row.end,
				"text": row.text,
				"metadata": row.metadata,
			}
			for row in SubtitleFragment.objects.order_by("video_id", "language", "source", "position")
		],
		"downloads": [
			{"id": row.id, "status": row.status} for row in Download.objects.order_by("pk")
		],
		"cache": files,
	}


def main():
	from appsettings.src.filesystem import Scanner

	reset()
	with (
		patch("download.src.yt_dlp_base.YtWrap.extract", extract),
		patch("appsettings.src.filesystem.rand_sleep", lambda config: None),
	):
		scanner = Scanner(ignore_error=True)
		scanner.scan()
		scanner.apply()
	print(json.dumps(snapshot(scanner), ensure_ascii=False))


if __name__ == "__main__":
	main()
