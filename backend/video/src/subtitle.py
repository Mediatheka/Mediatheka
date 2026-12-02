"""
functionality:
- download subtitles
- parse subtitles into it's cues
- index dubtitles
"""

import json
import math
import os
import re
from datetime import datetime
from html import unescape
from operator import itemgetter
from tempfile import TemporaryDirectory
from typing import TypedDict

from common.src.env_settings import EnvironmentSettings
from common.src.helper import rand_sleep
from django.db import transaction
from download.src.yt_dlp_base import YtWrap
from video.models import SubtitleFragment, Video
from yt_dlp.utils import orderedSet_from_options


class SubtitleCue(TypedDict):
    """describe single subtitle queue"""

    start: str
    end: str
    text: str
    idx: int


class YoutubeSubtitle:
    """handle video subtitle functionality"""

    def __init__(self, video):
        self.video = video
        self.languages = False

    def _sub_conf_parse(self):
        """add additional conf values to self"""
        languages_raw = self.video.config["downloads"]["subtitle"]
        if languages_raw:
            self.languages = [i.strip() for i in languages_raw.split(",")]

    def get_subtitles(self):
        """check what to do"""
        self._sub_conf_parse()
        if not self.languages:
            # no subtitles
            return False

        available_subtitles = self._get_all_subtitles("user")
        if self.video.config["downloads"]["subtitle_source"] == "auto":
            for lang, auto_cap in self._get_all_subtitles("auto").items():
                uploaded = available_subtitles.get(lang)
                if uploaded is None or (
                    not uploaded["url"] and auto_cap["url"]
                ):
                    available_subtitles[lang] = auto_cap

        all_sub_langs = tuple(available_subtitles.keys())
        relevant_subtitles = False
        try:
            relevant_subtitles = [
                available_subtitles[lang]
                for lang in orderedSet_from_options(
                    self.languages, {"all": all_sub_langs}, use_regex=True
                )
            ]
        except re.error as e:
            raise ValueError(
                f"wrong regex in subtitle config: {e.pattern}"
            ) from e

        return relevant_subtitles

    def _get_all_subtitles(self, source):
        """get video subtitles or automatic captions"""
        print(f"{self.video.youtube_id}: get {source} subtitles")
        youtube_meta_keys = {"user": "subtitles", "auto": "automatic_captions"}
        if not (youtube_meta_key := youtube_meta_keys.get(source, None)):
            raise ValueError(f"unknown subtitles source: {source}")
        all_subtitles = self.video.youtube_meta.get(youtube_meta_key)
        if not all_subtitles:
            return {}

        candidate_subtitles = {}
        for lang, all_formats in all_subtitles.items():
            if not re.fullmatch(r"[A-Za-z0-9-]{1,32}", lang):
                # Languages become filenames, unlike pseudo-tracks such as
                # live_chat.
                continue

            if not all_formats:
                continue

            subtitle = next(
                (
                    item
                    for ext in ("json3", "vtt")
                    for item in all_formats
                    if item.get("ext") == ext and item.get("url")
                ),
                {},
            )
            candidate_subtitles[lang] = {
                "ext": subtitle.get("ext", "vtt"),
                "lang": lang,
                "media_url": self.get_media_url(lang),
                "name": subtitle.get("name") or lang,
                "source": source,
                "url": subtitle.get("url"),
            }

        return candidate_subtitles

    def get_media_url(self, lang: str) -> str:
        """get media url"""
        base, _ = os.path.splitext(self.video.json_data["media_url"])
        return f"{base}.{lang}.vtt"

    def get_saved_subtitles(self) -> list[dict]:
        """Load saved subtitles in embedded metadata shape."""
        video_id = getattr(self.video, "youtube_id", None) or self.video.pk
        fragments = SubtitleFragment.objects.filter(video_id=video_id)
        return [
            {
                **fragment.metadata,
                "youtube_id": fragment.video_id,
                "subtitle_lang": fragment.language,
                "subtitle_source": fragment.source,
                "subtitle_index": fragment.position,
                "subtitle_start": SubtitleParser._ms_conv(
                    fragment.start * 1000
                ),
                "subtitle_end": SubtitleParser._ms_conv(fragment.end * 1000),
                "subtitle_line": fragment.text,
                "subtitle_fragment_id": "-".join(
                    map(
                        str,
                        (
                            fragment.video_id,
                            fragment.language,
                            fragment.position,
                        ),
                    )
                ),
            }
            for fragment in fragments
        ]

    @staticmethod
    def _timestamp_seconds(value) -> float:
        """Decode wire timestamps without changing their serialized form."""
        try:
            if isinstance(value, str) and ":" in value:
                hours, minutes, seconds = value.split(":")
                value = int(hours) * 3600 + int(minutes) * 60 + float(seconds)
            seconds = float(value)
        except (TypeError, ValueError) as err:
            raise ValueError("invalid subtitle timestamp") from err
        if not math.isfinite(seconds) or seconds < 0:
            raise ValueError("invalid subtitle timestamp")
        return seconds

    @staticmethod
    @transaction.atomic
    def replace_subtitles(video, documents, lang: str, source: str) -> None:
        """Replace one language/source only after validating every fragment."""
        fragments = []
        for document in documents:
            if (
                document.get("subtitle_lang") != lang
                or document.get("subtitle_source") != source
                or document.get("youtube_id") != video.pk
            ):
                raise ValueError("subtitle fragment identity mismatch")
            position = document["subtitle_index"]
            if not isinstance(position, int) or position < 1:
                raise ValueError("subtitle index must be a positive integer")
            start = YoutubeSubtitle._timestamp_seconds(
                document["subtitle_start"]
            )
            end = YoutubeSubtitle._timestamp_seconds(document["subtitle_end"])
            fragments.append(
                SubtitleFragment(
                    video=video,
                    language=lang,
                    source=source,
                    position=position,
                    start=start,
                    end=end,
                    text=document["subtitle_line"],
                    metadata={
                        key: value
                        for key, value in document.items()
                        if key
                        not in {
                            "subtitle_fragment_id",
                            "youtube_id",
                            "subtitle_lang",
                            "subtitle_source",
                            "subtitle_index",
                            "subtitle_start",
                            "subtitle_end",
                            "subtitle_line",
                        }
                    },
                )
            )
        if len({item.position for item in fragments}) != len(fragments):
            raise ValueError("duplicate subtitle indices")
        SubtitleFragment.objects.filter(
            video=video, language=lang, source=source
        ).delete()
        SubtitleFragment.objects.bulk_create(fragments)

    def download_subtitles(self, relevant_subtitles):
        """Archive selected languages and return tracks and failures."""
        subtitle_list = ", ".join(map(itemgetter("lang"), relevant_subtitles))
        print(
            f"{self.video.youtube_id}: downloading subtitles: {subtitle_list}"
        )
        indexed = []
        failures = []
        existing = {
            item["lang"]: item
            for item in self.video.json_data.get("subtitles", [])
        }
        for subtitle in relevant_subtitles:
            lang = subtitle["lang"]
            track = self._archive_subtitle(subtitle, existing.get(lang))
            if track is None:
                failures.append(lang)
            else:
                indexed.append(track)

        return indexed, failures

    def _archive_subtitle(self, subtitle, existing):
        dest_path = os.path.join(
            EnvironmentSettings.MEDIA_DIR, subtitle["media_url"]
        )
        saved_track = existing or subtitle
        if os.path.isfile(dest_path):
            self._restore_sidecar_index(dest_path, saved_track)
            return saved_track

        result = self._fetch_track(subtitle)
        if result is None:
            return None

        parser, text = result
        try:
            written = self._publish_subtitle(dest_path, text)
        except (OSError, UnicodeError):
            print(
                f"{self.video.youtube_id}-{subtitle['lang']}: "
                "subtitle write failed"
            )
            return None

        if not written:
            self._restore_sidecar_index(dest_path, saved_track)
            return saved_track

        if self.video.config["downloads"]["subtitle_index"]:
            self._index_track(parser)
        return subtitle

    def _restore_sidecar_index(self, path, track):
        """Rebuild rolled-back fragments from the recorded file on retry."""
        if not self.video.config["downloads"]["subtitle_index"]:
            return

        lang, source = track["lang"], track["source"]
        if source not in ("user", "auto"):
            return

        # A rolled-back replacement can leave stale fragments for this track.
        try:
            with open(path, encoding="utf-8") as sidecar:
                parser = SubtitleParser.from_vtt(sidecar.read(), lang, source)
        except (OSError, UnicodeError):
            print(f"{self.video.youtube_id}-{lang}: subtitle read failed")
            return

        if parser.all_cues:
            self._index_track(parser)

    def _index_track(self, parser):
        documents = parser.create_documents(self.video, parser.source)
        video = Video.objects.get(pk=self.video.youtube_id)
        self.replace_subtitles(video, documents, parser.lang, parser.source)

    @staticmethod
    def sidecar_language(path):
        """Accept the filename language codes used by archived WebVTT."""
        _, separator, lang = (
            os.path.basename(path).removesuffix(".vtt").rpartition(".")
        )
        if (
            separator
            and path.endswith(".vtt")
            and re.fullmatch(r"[A-Za-z0-9_-]{1,32}", lang)
        ):
            return lang
        return None

    @transaction.atomic
    def index_archive_sidecars(self, paths, *, repair=False):
        """Rebuild local tracks and search cues without writing sidecars."""
        data = self.video.json_data
        previous = {
            track["lang"]: track for track in data.get("subtitles", [])
        }
        tracks = dict(previous) if repair else {}
        for path in paths:
            lang = self.sidecar_language(path)
            if not lang or os.path.islink(path) or not os.path.isfile(path):
                continue
            try:
                with open(path, encoding="utf-8") as sidecar:
                    text = sidecar.read(16 * 1024 * 1024 + 1)
            except (OSError, UnicodeError):
                continue
            if len(text) > 16 * 1024 * 1024 or "\0" in text:
                continue
            source = previous.get(lang, {}).get("source")
            if source not in ("user", "auto"):
                source = "file"
            parser = SubtitleParser.from_vtt(text, lang, source)
            if not parser.all_cues:
                continue
            if self.video.config["downloads"]["subtitle_index"]:
                self._index_track(parser)
                SubtitleFragment.objects.filter(
                    video_id=self.video.youtube_id, language=lang
                ).exclude(source=source).delete()
            tracks[lang] = {
                "ext": "vtt",
                "lang": lang,
                "media_url": self.get_media_url(lang),
                "name": previous.get(lang, {}).get("name") or lang,
                "source": source,
                "url": None,
            }

        indexed = list(tracks.values())
        if indexed != data.get("subtitles", []):
            data["subtitles"] = indexed
            self.video.save_to_db()

    def _fetch_track(self, subtitle):
        """Try once more if the request fails or returns unusable data."""
        lang = subtitle["lang"]
        if subtitle["url"]:
            for _ in range(2):
                result = self._fetch_subtitle(subtitle)
                rand_sleep(self.video.config)
                if result is not None:
                    return result

        print(f"{self.video.youtube_id}-{lang}: subtitle request failed")
        return None

    def _fetch_subtitle(self, subtitle):
        """Return parsed cues and their sidecar text from one request."""
        try:
            response, _ = YtWrap({}, config=self.video.config).fetch_text(
                subtitle["url"]
            )
            if not response:
                return None

            lang, source = subtitle["lang"], subtitle["source"]
            if subtitle["ext"] == "vtt":
                parser = SubtitleParser.from_vtt(response, lang, source)
                return (parser, response) if parser.all_cues else None

            parser = SubtitleParser(response, lang, source)
            parser.process()
            if any(cue["text"].strip() for cue in parser.all_cues):
                return parser, parser.get_subtitle_str()
        except (
            AttributeError,
            KeyError,
            OSError,
            OverflowError,
            TypeError,
            ValueError,
        ):
            return None

        return None

    def _publish_subtitle(self, dest_path, subtitle_str):
        """Publish the complete file without replacing an existing sidecar."""
        folder = os.path.dirname(dest_path)
        os.makedirs(folder, exist_ok=True)
        with TemporaryDirectory(
            dir=folder, prefix=".subtitle-", ignore_cleanup_errors=True
        ) as staging:
            staged = os.path.join(staging, "subtitle.vtt")
            self.write_subtitle_file(staged, subtitle_str)
            try:
                os.link(staged, dest_path)
            except FileExistsError:
                if not os.path.isfile(dest_path):
                    raise
                return False
        return True

    def write_subtitle_file(self, dest_path, subtitle_str):
        """write subtitle file to disk"""
        # create folder here for first video of channel
        os.makedirs(os.path.split(dest_path)[0], exist_ok=True)
        with open(dest_path, "w", encoding="utf-8") as subfile:
            subfile.write(subtitle_str)

    def delete(self, subtitles=False):
        """delete subtitles from index and filesystem"""
        youtube_id = self.video.youtube_id
        videos_base = EnvironmentSettings.MEDIA_DIR
        # delete files
        if subtitles:
            files = [i["media_url"] for i in subtitles]
        else:
            if not self.video.json_data.get("subtitles"):
                return

            files = [i["media_url"] for i in self.video.json_data["subtitles"]]

        for file_name in files:
            file_path = os.path.join(videos_base, file_name)
            try:
                os.remove(file_path)
            except FileNotFoundError:
                print(f"{youtube_id}: {file_path} failed to delete")
        SubtitleFragment.objects.filter(video_id=youtube_id).delete()


class SubtitleParser:
    """Parse YouTube captions into cues for the sidecar and search index."""

    _VTT_TIMESTAMP = r"(?:[0-9]{2,9}:)?[0-5][0-9]:[0-5][0-9]\.[0-9]{3}"
    _VTT_TIMING = re.compile(
        rf"({_VTT_TIMESTAMP})[ \t]+-->[ \t]+({_VTT_TIMESTAMP})(?:[ \t].*)?"
    )

    def __init__(self, subtitle_str: str, lang: str, source: str) -> None:
        self.subtitle_raw = json.loads(subtitle_str)
        self.lang = lang
        self.source = source
        self.all_cues: list[SubtitleCue] = []

    @classmethod
    def from_vtt(cls, text: str, lang: str, source: str):
        """Read native and saved WebVTT into indexable cues."""
        parser = cls("{}", lang, source)
        text = (
            text.removeprefix("\ufeff")
            .replace("\r\n", "\n")
            .replace("\r", "\n")
        )
        if not re.fullmatch(r"WEBVTT(?:[ \t].*)?", text.partition("\n")[0]):
            return parser

        _, *blocks = re.split(r"\n[ \t]*\n+", text)
        for block in blocks:
            cue = cls._vtt_cue(block, len(parser.all_cues) + 1)
            if cue is not None:
                parser.all_cues.append(cue)
        return parser

    @classmethod
    def _vtt_cue(cls, block, index):
        timing, _, payload = block.partition("\n")
        if re.match(r"NOTE(?:[ \t]|$)|(?:STYLE|REGION)$", timing):
            return None
        if "-->" not in timing:
            # The first line is an optional cue identifier.
            timing, _, payload = payload.partition("\n")

        match = cls._VTT_TIMING.fullmatch(timing)
        if not match:
            return None
        start, end = (
            value if value.count(":") == 2 else f"00:{value}"
            for value in match.groups()
        )
        text = unescape(re.sub(r"<[^>\n]+>", "", payload)).strip()
        if not text or YoutubeSubtitle._timestamp_seconds(
            start
        ) >= YoutubeSubtitle._timestamp_seconds(end):
            return None
        return SubtitleCue(
            start=start,
            end=end,
            text=text.replace("\x00", "\ufffd"),
            idx=index,
        )

    def process(self) -> None:
        """extract relevant que data"""
        all_events = self.subtitle_raw.get("events")

        if not all_events:
            return

        if self.source == "auto":
            all_events = self._flat_auto_caption(all_events)

        for idx, event in enumerate(all_events):
            if "dDurationMs" not in event or "segs" not in event:
                # some events won't have a duration or segs
                print(f"skipping subtitle event without content: {event}")
                continue

            start_ms = float(event["tStartMs"])
            duration_ms = float(event["dDurationMs"])
            cue = SubtitleCue(
                start=self._ms_conv(start_ms),
                end=self._ms_conv(start_ms + duration_ms),
                text="".join([i.get("utf8") for i in event["segs"]]),
                idx=idx + 1,
            )
            self.all_cues.append(cue)

    @staticmethod
    def _flat_auto_caption(all_events):
        """flatten autocaption segments"""
        flatten = []
        for event in all_events:
            if "segs" not in event.keys():
                continue
            text = "".join([i.get("utf8") for i in event.get("segs")])
            if not text.strip():
                continue

            if flatten:
                # fix overlapping retiming issue
                last = flatten[-1]
                if "dDurationMs" not in last or "segs" not in last:
                    # some events won't have a duration or segs
                    print(f"skipping subtitle event without content: {event}")
                    continue

                last_end = last["tStartMs"] + last["dDurationMs"]
                if event["tStartMs"] < last_end:
                    joined = last["segs"][0]["utf8"] + "\n" + text
                    last["segs"][0]["utf8"] = joined
                    continue

            event.update({"segs": [{"utf8": text}]})
            flatten.append(event)

        return flatten

    @staticmethod
    def _ms_conv(ms):
        """convert ms to timestamp"""
        ms = round(float(ms))
        hours = str(int(ms // (1000 * 60 * 60)) % 24).zfill(2)
        minutes = str(int(ms // (1000 * 60)) % 60).zfill(2)
        secs = str(int(ms // 1000) % 60).zfill(2)
        millis = str(int(ms % 1000)).zfill(3)

        return f"{hours}:{minutes}:{secs}.{millis}"

    def get_subtitle_str(self):
        """create vtt text str from cues"""
        subtitle_str = f"WEBVTT\nKind: captions\nLanguage: {self.lang}"

        for cue in self.all_cues:
            stamp = f"{cue.get('start')} --> {cue.get('end')}"
            cue_text = f"\n\n{cue.get('idx')}\n{stamp}\n{cue.get('text')}"
            subtitle_str = subtitle_str + cue_text

        return subtitle_str

    def create_documents(self, video, source):
        """process documents"""
        documents = self._chunk_list(video.youtube_id)
        channel = video.json_data.get("channel")
        meta_dict = {
            "subtitle_channel": channel.get("channel_name"),
            "subtitle_channel_id": channel.get("channel_id"),
            "subtitle_lang": self.lang,
            "subtitle_last_refresh": int(datetime.now().timestamp()),
            "subtitle_source": source,
            "title": video.json_data.get("title"),
            "youtube_id": video.youtube_id,
        }

        _ = [i.update(meta_dict) for i in documents]

        return documents

    def _chunk_list(self, youtube_id):
        """join cues for bulk import"""
        chunk_list = []

        chunk = {}
        for cue in self.all_cues:
            if chunk:
                text = f"{chunk.get('subtitle_line')} {cue.get('text')}\n"
                chunk["subtitle_line"] = text
            else:
                idx = len(chunk_list) + 1
                chunk = {
                    "subtitle_index": idx,
                    "subtitle_line": cue.get("text"),
                    "subtitle_start": cue.get("start"),
                }

            chunk["subtitle_fragment_id"] = f"{youtube_id}-{self.lang}-{idx}"
            chunk["subtitle_end"] = cue.get("end")

            if cue["idx"] % 5 == 0:
                chunk_list.append(chunk)
                chunk = {}

        if chunk:
            chunk_list.append(chunk)

        return chunk_list
