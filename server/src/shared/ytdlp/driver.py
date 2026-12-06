"""Bridge between the TypeScript yt-dlp adapter and the yt-dlp library.

The adapter starts this file with the image's Python and writes one JSON
request to stdin. Cookies travel only through that request, never through
process arguments or files, and the jar yt-dlp saved comes back in the
result. Every protocol message is one JSON line on the original stdout;
anything yt-dlp or Python prints goes to stderr, which the adapter discards
because it can contain cookie values.
"""

import io
import json
import math
import os
import sys
from contextlib import redirect_stderr

PROTOCOL = os.fdopen(os.dup(1), "w", encoding="utf-8", buffering=1)
os.dup2(2, 1)


def plain(value):
	"""Turn an info dict into strict JSON values without adding keys."""
	if isinstance(value, dict):
		return {str(key): plain(item) for key, item in value.items()}
	if isinstance(value, (list, tuple, set, frozenset)):
		return [plain(item) for item in value]
	if value is None or isinstance(value, (str, bool, int)):
		return value
	if isinstance(value, float):
		return value if math.isfinite(value) else None
	if hasattr(value, "__iter__") and type(value).__name__ == "LazyList":
		return [plain(item) for item in value]
	return repr(value)


def emit(message):
	PROTOCOL.write(json.dumps(message, ensure_ascii=False, allow_nan=False) + "\n")
	PROTOCOL.flush()


class Logger:
	"""Forward warnings and errors; the adapter logs only their category."""

	def debug(self, message):
		pass

	def warning(self, message):
		emit({"event": "log", "level": "warning", "message": str(message)})

	def error(self, message):
		emit({"event": "log", "level": "error", "message": str(message)})


PROGRESS_FIELDS = (
	"status",
	"downloaded_bytes",
	"total_bytes",
	"total_bytes_estimate",
	"_percent_str",
	"_total_bytes_str",
	"_total_bytes_estimate_str",
	"_speed_str",
	"_eta_str",
)


def progress_hook(status):
	info = status.get("info_dict") or {}
	event = {field: plain(status.get(field)) for field in PROGRESS_FIELDS}
	event.update({"event": "progress", "id": info.get("id"), "title": info.get("title")})
	emit(event)


def jar_text(cookie_io):
	if cookie_io is None:
		return None
	# yt-dlp truncates the stream on save without rewinding it.
	return cookie_io.getvalue().strip("\x00")


def run(request):
	import yt_dlp
	from yt_dlp.networking.exceptions import RequestError
	from http import cookiejar

	params = dict(request.get("params") or {})
	params["logger"] = Logger()
	cookie_io = None
	if request.get("cookie") is not None:
		cookie_io = io.StringIO(request["cookie"])
		params["cookiefile"] = cookie_io
	action = request["action"]
	if action == "download":
		params["progress_hooks"] = [progress_hook]

	def failure(kind, error):
		return {"event": "result", "ok": False, "error_type": kind, "error": str(error), "cookie": jar_text(cookie_io)}

	if action == "fetch_text":
		try:
			with yt_dlp.YoutubeDL(params) as ydl:
				with ydl.urlopen(request["url"]) as response:
					text = response.read().decode("utf-8")
		except (RequestError, cookiejar.LoadError, yt_dlp.utils.DownloadError, UnicodeDecodeError) as err:
			return failure("request", err)
		return {"event": "result", "ok": True, "text": text, "cookie": jar_text(cookie_io)}

	# Cookie loaders can print malformed lines containing secrets.
	with redirect_stderr(io.StringIO()):
		ydl = yt_dlp.YoutubeDL(params)
		if action == "extract" and cookie_io is not None:
			try:
				_ = ydl.cookiejar
			except (cookiejar.LoadError, yt_dlp.utils.DownloadError):
				return {"event": "result", "ok": False, "error_type": "invalid_cookie", "error": "", "cookie": None}
	try:
		with ydl:
			try:
				info = ydl.extract_info(request["url"], download=action == "download")
			except yt_dlp.utils.ExtractorError as err:
				return failure("extractor", err)
			except yt_dlp.utils.DownloadError as err:
				return failure("download", err)
	finally:
		if cookie_io is not None:
			cookie_io.seek(0)
	return {"event": "result", "ok": True, "info": plain(info), "cookie": jar_text(cookie_io)}


def version(request):
	from yt_dlp import version as release

	return {
		"event": "version",
		"version": release.__version__,
		"channel": getattr(release, "CHANNEL", None),
		"release_git_head": getattr(release, "RELEASE_GIT_HEAD", None),
		"path": os.path.dirname(os.path.dirname(os.path.abspath(release.__file__))),
	}


def main():
	request = json.load(sys.stdin)
	# An updated yt-dlp (APP_AUTO_UPDATE_YTDLP) shadows the bundled one.
	for entry in reversed(request.get("sys_path") or []):
		sys.path.insert(0, entry)
	if request["action"] == "version":
		emit(version(request))
	else:
		emit(run(request))


if __name__ == "__main__":
	main()
