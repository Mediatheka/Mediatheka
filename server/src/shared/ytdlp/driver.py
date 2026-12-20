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
	"speed",
	"_percent_str",
	"_eta_str",
)


def progress_hook(status):
	info = status.get("info_dict") or {}
	event = {field: plain(status.get(field)) for field in PROGRESS_FIELDS}
	event.update({"event": "progress", "id": info.get("id"), "title": info.get("title")})
	emit(event)


def stream_status(error):
	"""The HTTP status a failed stream request ended with, None for another failure."""
	seen = set()
	while error is not None and id(error) not in seen:
		seen.add(id(error))
		status = getattr(error, "status", None)
		if isinstance(status, int):
			return status
		following = error.__cause__ or error.__context__
		exc_info = getattr(error, "exc_info", None)
		if following is None and exc_info and len(exc_info) > 1:
			following = exc_info[1]
		error = following
	return None


def recording_downloader(yt_dlp, stream_requests):
	"""A YoutubeDL that notes how every stream request ended, the format checks and HLS manifests included.

	With check_formats yt-dlp drops a format whose check failed without saying why, and its final error only
	says that no format is available; a manifest an extractor could not fetch leaves only "No video formats
	found". The notes keep what each request answered, the successful ones too, so a caller can tell streams
	that were all refused from streams of which some were reachable.
	"""
	from yt_dlp.extractor.common import InfoExtractor

	def note(kind, format_id, ok, status):
		stream_requests.append({"kind": kind, "format_id": format_id, "ok": ok, "status": status})

	class Recording(yt_dlp.YoutubeDL):
		manifest = False

		def urlopen(self, req):
			if not self.manifest:
				return super().urlopen(req)
			try:
				response = super().urlopen(req)
			except Exception as err:
				note("manifest", None, False, stream_status(err))
				raise
			note("manifest", None, True, getattr(response, "status", None))
			return response

		def dl(self, name, info, subtitle=False, test=False):
			if subtitle:
				return super().dl(name, info, subtitle=subtitle, test=test)
			format_id = str(info.get("format_id"))
			try:
				result = super().dl(name, info, subtitle=subtitle, test=test)
			except Exception as err:
				note("stream", format_id, False, stream_status(err))
				raise
			ok = not (isinstance(result, tuple) and not result[0])
			note("stream", format_id, ok, None)
			return result

	extract_m3u8 = InfoExtractor._extract_m3u8_formats_and_subtitles

	# Marks the requests of a manifest fetch only; what the extractor does with the answer stays unchanged.
	def recorded_m3u8(extractor, *args, **kwargs):
		downloader = extractor._downloader
		if not isinstance(downloader, Recording) or downloader.manifest:
			return extract_m3u8(extractor, *args, **kwargs)
		downloader.manifest = True
		try:
			return extract_m3u8(extractor, *args, **kwargs)
		finally:
			downloader.manifest = False

	InfoExtractor._extract_m3u8_formats_and_subtitles = recorded_m3u8
	return Recording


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
	stream_requests = []
	downloader = yt_dlp.YoutubeDL
	if action == "download":
		params["progress_hooks"] = [progress_hook]
		downloader = recording_downloader(yt_dlp, stream_requests)

	def failure(kind, error):
		result = {"event": "result", "ok": False, "error_type": kind, "error": str(error), "cookie": jar_text(cookie_io)}
		if stream_requests:
			result["stream_requests"] = stream_requests
		return result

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
		ydl = downloader(params)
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
