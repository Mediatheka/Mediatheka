"""extract metadata from video streams"""

import json
import subprocess
from os import stat


class MediaStreamExtractor:
    """extract stream metadata"""

    def __init__(self, media_path, *, archived_mp4=False):
        self.media_path = media_path
        self.archived_mp4 = archived_mp4
        self.metadata = []
        self.duration = 0

    def extract_metadata(self) -> list[dict]:
        """entry point to extract metadata"""

        # Treat an archive as a self-contained, local MP4.
        input_options = (
            ["-protocol_whitelist", "file", "-f", "mov", "-enable_drefs", "0"]
            if self.archived_mp4
            else []
        )
        cmd = [
            "ffprobe",
            "-v",
            "quiet",
            "-print_format",
            "json",
            "-show_streams",
            "-show_format",
            *input_options,
            self.media_path,
        ]
        result = subprocess.run(
            cmd, capture_output=True, text=True, check=False
        )

        if result.returncode != 0:
            return self.metadata

        data = json.loads(result.stdout)
        try:
            duration = data.get("format", {}).get("duration", 0)
            self.duration = max(0, int(float(duration)))
        except (TypeError, ValueError, OverflowError):
            self.duration = 0
        for stream in data.get("streams") or []:
            self.process_stream(stream)

        return self.metadata

    def process_stream(self, stream) -> None:
        """parse stream to metadata"""
        codec_type = stream.get("codec_type")
        if codec_type == "video":
            self._extract_video_metadata(stream)
        elif codec_type == "audio":
            self._extract_audio_metadata(stream)

    def _extract_video_metadata(self, stream) -> None:
        """parse video metadata"""
        if "bit_rate" not in stream:
            # is probably thumbnail
            return

        self.metadata.append(
            {
                "bitrate": int(stream.get("bit_rate", 0)),
                "codec": stream["codec_name"],
                "height": stream["height"],
                "index": stream["index"],
                "type": "video",
                "width": stream["width"],
            }
        )

    def _extract_audio_metadata(self, stream) -> None:
        """extract audio metadata"""
        self.metadata.append(
            {
                "bitrate": int(stream.get("bit_rate", 0)),
                "codec": stream.get("codec_name", "undefined"),
                "index": stream["index"],
                "type": "audio",
            }
        )

    def get_file_size(self) -> int:
        """get filesize in bytes"""
        return stat(self.media_path).st_size
