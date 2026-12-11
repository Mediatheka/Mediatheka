"""Write and read the tags of an audiobook part (.m4a) with mutagen.

Audiobookshelf reads artist, album artist, album, composer (narrator), title,
track, year, the movement atoms as series and series part, and the freeform
iTunes atoms "series", "series-part" and "language". ffmpeg cannot write the
movement atoms, so this helper does, on the image's Python, which has mutagen
as a yt-dlp dependency. The TypeScript side sends one JSON request on stdin;
the answer is one JSON line on stdout.

write: {"action": "write", "items": [{"path": ..., "tags": {"title": ...,
        "artist": ..., "album_artist": ..., "album": ..., "composer": ...,
        "track": n, "series": ..., "series_part": ..., "year": ...,
        "language": ...}}, ...]}, every part of a book in one process.
        A null value removes its atom, so an edit that clears a field clears it
        in the file too.
read:  {"action": "read", "path": ...}
"""

import json
import re
import sys

from mutagen.mp4 import MP4, AtomDataType, MP4FreeForm

FREEFORM = "----:com.apple.iTunes:"
TEXT = {
	"title": "\xa9nam",
	"artist": "\xa9ART",
	"album_artist": "aART",
	"album": "\xa9alb",
	"composer": "\xa9wrt",
	"year": "\xa9day",
	"series": "\xa9mvn",
}
FREE = {"series": "series", "series_part": "series-part", "language": "language"}


def free(value):
	return [MP4FreeForm(value.encode("utf-8"), dataformat=AtomDataType.UTF8)]


def write_one(path, tags):
	mp4 = MP4(path)
	if mp4.tags is None:
		mp4.add_tags()
	for field, key in TEXT.items():
		value = tags.get(field)
		if value:
			mp4[key] = [str(value)]
		else:
			mp4.pop(key, None)
	track = tags.get("track")
	if track:
		# The number alone: a total would change every part whenever one is appended.
		mp4["trkn"] = [(int(track), 0)]
	else:
		mp4.pop("trkn", None)
	part = tags.get("series_part")
	# The movement index is a 16-bit integer atom: only a plain ASCII number fits. Anything else ("1.5", "²", "١٢")
	# lives only in the freeform series-part.
	if part and re.fullmatch(r"[0-9]{1,5}", str(part), re.ASCII) and int(part) <= 65535:
		mp4["\xa9mvi"] = [int(part)]
	else:
		mp4.pop("\xa9mvi", None)
	for field, name in FREE.items():
		value = tags.get(field)
		if value:
			mp4[FREEFORM + name] = free(str(value))
		else:
			mp4.pop(FREEFORM + name, None)
	mp4.save(path)


def write(request):
	for item in request["items"]:
		try:
			write_one(item["path"], item["tags"])
		except Exception as error:  # noqa: BLE001 - reported with the file it concerns
			return {"ok": False, "error": f"{type(error).__name__}: {error}", "path": item["path"]}
	return {"ok": True}


def first(mp4, key):
	values = mp4.get(key)
	if not values:
		return None
	value = values[0]
	if isinstance(value, MP4FreeForm):
		return bytes(value).decode("utf-8")
	if isinstance(value, tuple):
		return list(value)
	return value


def read(request):
	mp4 = MP4(request["path"])
	answer = {field: first(mp4, key) for field, key in TEXT.items()}
	answer["track"] = first(mp4, "trkn")
	answer["series_index"] = first(mp4, "\xa9mvi")
	for field, name in FREE.items():
		answer[f"free_{field}"] = first(mp4, FREEFORM + name)
	return {"ok": True, "tags": answer}


def main():
	request = json.load(sys.stdin)
	try:
		answer = write(request) if request["action"] == "write" else read(request)
	except Exception as error:  # noqa: BLE001 - every failure is reported as data
		answer = {"ok": False, "error": f"{type(error).__name__}: {error}"}
	sys.stdout.write(json.dumps(answer, ensure_ascii=False) + "\n")


if __name__ == "__main__":
	main()
