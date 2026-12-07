"""Read and write the MP4 archive tags with mutagen, as Django does.

The archive format is mutagen's: backend/video/src/archive_metadata.py writes
the iTunes ilst atoms below and a freeform "----:media.archive:metadata" atom
that ffmpeg can neither copy nor write. The TypeScript side starts this file
with the image's Python (the one that runs yt-dlp, which brings mutagen) and
sends one JSON request on stdin; the answer is one JSON line on stdout.

write: {"action": "write", "path": ..., "title": ..., "channel_name": ...,
        "description": ..., "published": ... or null, "block": {...},
        "cover": base64 or null, "cover_format": "jpeg" | "png"}
read:  {"action": "read", "path": ...}; the answer carries the text tags, the
       cover and the channel art atoms (base64), as IndexFromEmbed reads them
"""

import base64
import json
import sys

from mutagen.mp4 import MP4, MP4Cover, MP4FreeForm

ARCHIVE_TAG = "----:media.archive:metadata"
MAX_BLOCK = 16 * 1024 * 1024


def write(request):
	block = request["block"]
	description = request["description"] or ""
	# json.dumps of the block as write_archive_tags encodes it, byte for byte.
	tags = {
		"\xa9nam": [request["title"]],
		"\xa9ART": [request["channel_name"]],
		"desc": [description],
		"ldes": [description],
		ARCHIVE_TAG: [MP4FreeForm(json.dumps(block, ensure_ascii=False).encode())],
	}
	if request.get("published"):
		tags["\xa9day"] = [request["published"]]
	if request.get("cover") is not None:
		image_format = MP4Cover.FORMAT_PNG if request["cover_format"] == "png" else MP4Cover.FORMAT_JPEG
		tags["covr"] = [MP4Cover(base64.b64decode(request["cover"]), imageformat=image_format)]
	mp4 = MP4(request["path"])
	for key, value in tags.items():
		mp4[key] = value
	mp4.save(request["path"])
	return {"ok": True}


ART_KEYS = ("channel_banner", "channel_icon", "channel_tv")


def first_bytes(items):
	if not items or not isinstance(items, list) or not isinstance(items[0], bytes):
		return None
	return base64.b64encode(bytes(items[0])).decode()


def text(mp4, key):
	values = mp4.get(key)
	return values[0] if values else None


def read(request):
	mp4 = MP4(request["path"])
	metadata = mp4.get(ARCHIVE_TAG)
	block = None
	if metadata is not None:
		if (
			not isinstance(metadata, list)
			or len(metadata) != 1
			or not isinstance(metadata[0], MP4FreeForm)
			or len(metadata[0]) > MAX_BLOCK
		):
			return {"ok": False, "error": "Invalid embedded metadata tag"}
		block = bytes(metadata[0]).decode()
	covers = mp4.get("covr") or []
	cover = covers[0] if covers else None
	return {
		# IndexFromEmbed._restore_art_item reads the first item of each art atom when it is bytes.
		"art": {key: first_bytes(mp4.get(f"----:media.archive:{key}")) for key in ART_KEYS},
		"ok": True,
		# The block stays text: the reader decodes and validates it.
		"block": block,
		"title": text(mp4, "\xa9nam"),
		"artist": text(mp4, "\xa9ART"),
		"description": text(mp4, "desc"),
		"long_description": text(mp4, "ldes"),
		"day": text(mp4, "\xa9day"),
		"cover": base64.b64encode(bytes(cover)).decode() if cover is not None else None,
		"cover_format": None if cover is None else ("png" if cover.imageformat == MP4Cover.FORMAT_PNG else "jpeg"),
	}


def main():
	request = json.load(sys.stdin)
	try:
		answer = write(request) if request["action"] == "write" else read(request)
	except Exception as error:  # noqa: BLE001 - every failure is reported as data
		answer = {"ok": False, "error": f"{type(error).__name__}: {error}"}
	sys.stdout.write(json.dumps(answer, ensure_ascii=False) + "\n")


if __name__ == "__main__":
	main()
