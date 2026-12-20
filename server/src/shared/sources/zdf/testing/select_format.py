"""yt-dlp's format selector over a recorded ZDF episode, without the network.

Reads {"info", "format", "format_sort"} as JSON from stdin, where info is what yt-dlp 2026.08.19's zdf extractor
answered for an episode (yt-dlp -J, trimmed to the fields of its formats), and prints the formats yt-dlp would
download. Nothing is fetched: the formats are taken as the extractor listed them.
"""

import json
import sys

import yt_dlp

request = json.load(sys.stdin)


class Quiet:
	def debug(self, message):
		pass

	def warning(self, message):
		pass

	def error(self, message):
		pass


params = {"quiet": True, "simulate": True, "skip_download": True, "noplaylist": True, "logger": Quiet()}
if request.get("format"):
	params["format"] = request["format"]
if request.get("format_sort"):
	params["format_sort"] = request["format_sort"]
info = dict(request["info"])
info.setdefault("extractor", "zdf")
info.setdefault("extractor_key", "ZDF")
info.setdefault("webpage_url", f"https://www.zdf.de/video/{info['id']}")
try:
	with yt_dlp.YoutubeDL(params) as ydl:
		chosen = ydl.process_video_result(info, download=False)
	picked = chosen.get("requested_formats") or [chosen]
	fields = ("format_id", "width", "height", "language", "format_note", "ext", "vcodec", "acodec", "protocol")
	print(json.dumps({"ok": True, "formats": [{key: item.get(key) for key in fields} for item in picked]}))
except (yt_dlp.utils.DownloadError, yt_dlp.utils.ExtractorError) as err:
	print(json.dumps({"ok": False, "error": str(err)}))
