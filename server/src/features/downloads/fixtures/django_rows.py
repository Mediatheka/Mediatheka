"""Record the queue rows Django's extract task writes for the recorded answers.

Runs PendingList as task.tasks.extrac_dl does, with only the outside world
replaced: YtWrap.extract answers from answers.json, thumbnails, is_shorts and
sleeps do nothing. Needs a disposable Django database without the fixture
channel and videos; writes expected-rows.json beside this file.

DJANGO_SETTINGS_MODULE=config.settings PYTHONPATH=backend python django_rows.py
"""

import copy
import json
import os
import sys
from unittest.mock import patch

import django

django.setup()

from channel.models import Channel  # noqa: E402
from common.models import QueueEntry  # noqa: E402
from common.src.urlparser import Parser  # noqa: E402
from download.models import Download  # noqa: E402
from download.src.queue import PendingList  # noqa: E402
from video.models import Video  # noqa: E402

HERE = os.path.dirname(os.path.abspath(__file__))
ANSWERS = json.load(open(os.path.join(HERE, "answers.json")))
SCENARIOS = json.load(open(os.path.join(HERE, "scenarios.json")))


def extract(self, url):
    answer = ANSWERS.get(url)
    if answer is None:
        return None, f"ERROR: no recorded answer for {url}"
    if "error" in answer:
        return None, answer["error"]
    return copy.deepcopy(answer), None


def reset():
    Download.objects.all().delete()
    QueueEntry.objects.filter(queue="download:pending").delete()


def run(scenario):
    entries = Parser(scenario["ids"], use_cache=False).parse()
    PendingList(
        youtube_ids=entries,
        auto_start=scenario["auto_start"],
        flat=scenario["flat"],
        force=scenario["force"],
    ).parse_url_list(status=scenario["status"])


def snapshot():
    rows = []
    for row in Download.objects.order_by("pk"):
        metadata = dict(row.metadata)
        if "members_checked_at" in metadata:
            metadata["members_checked_at"] = "<time>"
        rows.append(
            {
                "id": row.pk,
                "channel_id": row.channel_id,
                "title": row.title,
                "status": row.status,
                "video_type": row.video_type,
                "metadata": metadata,
            }
        )
    queue = list(
        QueueEntry.objects.filter(queue="download:pending")
        .order_by("position")
        .values_list("value", flat=True)
    )
    return {"rows": rows, "queue": queue}


def main():
    ids = {"jNQXAC9IVRw", "abcdefghijk", "shortsvid01", "upcoming001"}
    if Video.objects.filter(pk__in=ids).exists() or Channel.objects.filter(
        pk="UC4QobU6STFB0P71PMvOGN5A"
    ).exists():
        sys.exit("the database already indexes fixture videos or channels")
    by_name = {item["name"]: item for item in SCENARIOS}
    result = {}
    with (
        patch("download.src.yt_dlp_base.YtWrap.extract", extract),
        patch("download.src.queue.rand_sleep"),
        patch("download.src.queue.is_shorts", lambda vid: vid == "shortsvid01"),
        patch("download.src.queue.ThumbManager"),
        patch("channel.src.index.ThumbManager"),
        patch("channel.src.index.rand_sleep", create=True),
    ):
        for scenario in SCENARIOS:
            reset()
            if scenario.get("setup"):
                run(by_name[scenario["setup"]])
            run(scenario)
            result[scenario["name"]] = snapshot()
    reset()
    with open(os.path.join(HERE, "expected-rows.json"), "w") as out:
        json.dump(result, out, indent="\t", ensure_ascii=False)
        out.write("\n")


main()
