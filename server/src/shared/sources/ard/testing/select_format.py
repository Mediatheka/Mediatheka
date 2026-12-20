"""yt-dlp's ARD extractor and format selector over a recorded episode page, without the network.

Reads {"page", "url", "format", "format_sort"} as JSON from stdin and prints the formats yt-dlp would download.
The page is answered from the request instead of ARD's API. HLS playlists are not fetched: each counts as one
rendition with video and audio, as tall as "hls_height" (1080 by default), which is what ARD's masters offer at most.
"""

import json
import sys

import yt_dlp
from yt_dlp.extractor.ard import ARDBetaMediathekIE

request = json.load(sys.stdin)


def page(self, url, video_id, *args, **kwargs):
	return request["page"]


def playlist(self, url, video_id, m3u8_id=None, **kwargs):
	height = request.get("hls_height", 1080)
	rendition = {
		"format_id": f"{m3u8_id}-{height}",
		"url": url,
		"ext": "mp4",
		"protocol": "m3u8_native",
		"height": height,
		"width": height * 16 // 9,
		"vcodec": "avc1.64002a",
		"acodec": "mp4a.40.2",
	}
	return [rendition], {}


class Quiet:
	def debug(self, message):
		pass

	def warning(self, message):
		pass

	def error(self, message):
		pass


ARDBetaMediathekIE._download_json = page
ARDBetaMediathekIE._extract_m3u8_formats_and_subtitles = playlist
params = {"quiet": True, "simulate": True, "skip_download": True, "noplaylist": True, "logger": Quiet()}
if request.get("format"):
	params["format"] = request["format"]
if request.get("format_sort"):
	params["format_sort"] = request["format_sort"]
try:
	with yt_dlp.YoutubeDL(params) as ydl:
		info = ydl.extract_info(request["url"], download=False)
	picked = info.get("requested_formats") or [info]
	fields = ("format_id", "width", "height", "language", "url")
	print(json.dumps({"ok": True, "formats": [{key: item.get(key) for key in fields} for item in picked]}))
except yt_dlp.utils.DownloadError as err:
	print(json.dumps({"ok": False, "error": str(err)}))
