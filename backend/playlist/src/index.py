"""
functionality:
- get metadata from youtube for a playlist
- index and update in PostgreSQL
"""

from datetime import datetime

from common.src.index_generic import YouTubeItem
from download.src.thumbnails import ThumbManager
from playlist.models import PlaylistEntry
from video.models import Video, VideoWatch
from video.src import index as video_index


class YoutubePlaylist(YouTubeItem):
    """represents a single youtube playlist"""

    index_name = "playlist"
    yt_obs = {
        "extract_flat": True,
        "allow_playlist_files": True,
    }
    yt_base = "https://www.youtube.com/playlist?list="

    def __init__(self, youtube_id):
        super().__init__(youtube_id)
        self.all_members = False
        self.nav = False

    def build_json(self, scrape=False):
        """collection to create json_data"""
        self.get_from_db()
        if self.json_data:
            subscribed = self.json_data.get("playlist_subscribed")
            playlist_sort_order = self.json_data.get("playlist_sort_order")
        else:
            subscribed = False
            playlist_sort_order = "top"

        sort_order = 1 if playlist_sort_order == "top" else -1
        playlist_items = f"::{sort_order}"

        if scrape or not self.json_data:
            self.get_from_youtube(
                obs_overwrite={"playlist_items": playlist_items}
            )
            if not self.youtube_meta:
                self.json_data = False
                return

            self.process_youtube_meta()
            self._ensure_channel()
            ids_found = self.get_local_vids()
            self.get_entries(ids_found)
            self.json_data.update(
                {
                    "playlist_entries": self.all_members,
                    "playlist_subscribed": subscribed,
                    "playlist_sort_order": playlist_sort_order,
                }
            )

    def process_youtube_meta(self):
        """extract relevant fields from youtube"""
        try:
            playlist_thumbnail = self.youtube_meta["thumbnails"][-1]["url"]
        except IndexError:
            print(f"{self.youtube_id}: thumbnail extraction failed")
            playlist_thumbnail = False

        if not self.youtube_meta.get("channel_id"):
            raise ValueError("Failed to extract Channel ID for Playlist")

        self.json_data = {
            "playlist_id": self.youtube_id,
            "playlist_active": True,
            "playlist_name": self.youtube_meta["title"],
            "playlist_channel": self.youtube_meta["channel"],
            "playlist_channel_id": self.youtube_meta["channel_id"],
            "playlist_thumbnail": playlist_thumbnail,
            "playlist_last_refresh": int(datetime.now().timestamp()),
            "playlist_type": "regular",
        }
        if self.youtube_meta.get("description"):
            self.json_data["playlist_description"] = self.youtube_meta[
                "description"
            ]

    def _ensure_channel(self):
        """make sure channel is indexed"""
        from channel.src.index import YoutubeChannel

        channel_id = self.json_data["playlist_channel_id"]
        channel_handler = YoutubeChannel(channel_id)
        channel_handler.build_json(upload=True)

    def get_playlist_videos(self):
        """get all playlist videos"""
        ids = PlaylistEntry.objects.filter(
            playlist_id=self.youtube_id
        ).values_list("video_id", flat=True)
        return [{"youtube_id": video_id} for video_id in ids]

    def get_local_vids(self) -> list[str]:
        """get local video ids from youtube entries"""
        ids = [i["id"] for i in self.youtube_meta["entries"]]
        return list(
            Video.objects.filter(pk__in=ids).values_list("pk", flat=True)
        )

    def get_entries(self, ids_found) -> None:
        """get all videos in playlist, match downloaded with ids_found"""
        all_members = []
        for idx, entry in enumerate(self.youtube_meta["entries"]):
            to_append = {
                "youtube_id": entry["id"],
                "title": entry["title"],
                "uploader": entry.get("channel"),
                "idx": idx,
                "downloaded": entry["id"] in ids_found,
            }
            all_members.append(to_append)

        self.all_members = all_members

    def get_playlist_art(self):
        """download artwork of playlist"""
        url = self.json_data["playlist_thumbnail"]
        ThumbManager(self.youtube_id, item_type="playlist").download(url)

    def change_subscribe(self, new_subscribe_state: bool):
        """change subscribe status"""
        self.build_json()
        self.json_data["playlist_subscribed"] = new_subscribe_state
        self.save_to_db()
        return self.json_data

    def add_vids_to_playlist(self):
        """Membership represented by PlaylistEntry, not video JSON."""
        return None

    def remove_vids_from_playlist(self):
        """remove playlist ids from videos if needed"""
        return None

    def match_local(self):
        """match local videos as indexed"""
        ids = [i["youtube_id"] for i in self.json_data["playlist_entries"]]
        indexed_vids = {
            video.pk: video
            for video in Video.objects.filter(pk__in=ids).select_related(
                "channel"
            )
        }

        new_entries = []
        for entry in self.json_data["playlist_entries"]:
            if local_vid := indexed_vids.get(entry["youtube_id"]):
                entry.update(
                    {
                        "title": local_vid.title,
                        "uploader": local_vid.channel.name,
                        "downloaded": True,
                    }
                )
            new_entries.append(entry)

        self.json_data["playlist_entries"] = new_entries
        self.save_to_db()

    def update_playlist(self, skip_on_empty=False):
        """update metadata for playlist with data from YouTube"""
        self.build_json(scrape=True)
        if not self.json_data:
            # return false to deactivate
            return False

        if skip_on_empty:
            has_item_downloaded = any(
                i["downloaded"] for i in self.json_data["playlist_entries"]
            )
            if not has_item_downloaded:
                return True

        self.save_to_db()
        self.add_vids_to_playlist()
        self.remove_vids_from_playlist()
        self.get_playlist_art()
        return True

    def change_sort_order(self, new_sort_order):
        """update sort order of playlist"""
        playlist = YoutubePlaylist(self.youtube_id)
        playlist.build_json()
        playlist.json_data["playlist_sort_order"] = new_sort_order
        playlist.save_to_db()

        return playlist.json_data

    def build_nav(self, youtube_id):
        """find next and previous in playlist of a given youtube_id"""
        all_entries_available = self.json_data["playlist_entries"]
        all_entries = [i for i in all_entries_available if i["downloaded"]]
        current = [i for i in all_entries if i["youtube_id"] == youtube_id]
        # stop if not found or playlist of 1
        if not current or not len(all_entries) > 1:
            return

        current_idx = all_entries.index(current[0])
        if current_idx == 0:
            previous_item = None
        else:
            previous_item = all_entries[current_idx - 1]
            prev_id = previous_item["youtube_id"]
            previous_item["vid_thumb"] = f"/media/thumb/video/{prev_id}.jpg"

        if current_idx == len(all_entries) - 1:
            next_item = None
        else:
            next_item = all_entries[current_idx + 1]
            next_id = next_item["youtube_id"]
            next_item["vid_thumb"] = f"/media/thumb/video/{next_id}.jpg"

        self.nav = {
            "playlist_meta": {
                "current_idx": current[0]["idx"],
                "playlist_id": self.youtube_id,
                "playlist_name": self.json_data["playlist_name"],
                "playlist_channel": self.json_data["playlist_channel"],
            },
            "playlist_previous": previous_item,
            "playlist_next": next_item,
        }
        return

    def delete_metadata(self):
        """delete metadata for playlist"""
        self.delete_videos_metadata()
        self.delete_from_db()

    def is_custom_playlist(self):
        """check if is custom playlist"""
        if not self.json_data:
            self.get_from_db()

        return self.json_data["playlist_type"] == "custom"

    def delete_videos_metadata(self, channel_id=None):
        """delete video metadata for a specific channel"""
        self.get_from_db()
        playlist = self.json_data["playlist_entries"]
        i = 0
        while i < len(playlist):
            video_id = playlist[i]["youtube_id"]
            video = video_index.YoutubeVideo(video_id)
            video.get_from_db()
            if (
                channel_id is None
                or video.json_data["channel"]["channel_id"] == channel_id
            ):
                playlist.pop(i)
                self.remove_playlist_from_video(video_id)
                i -= 1
            i += 1
        self.set_playlist_thumbnail()
        self.save_to_db()

    def delete_videos_playlist(self):
        """delete playlist with all videos"""
        print(f"{self.youtube_id}: delete playlist")
        self.get_from_db()
        all_youtube_id = [
            i["youtube_id"]
            for i in self.json_data["playlist_entries"]
            if i["downloaded"]
        ]
        for youtube_id in all_youtube_id:
            video_index.YoutubeVideo(youtube_id).delete_media_file()

        self.delete_metadata()

    def create(self, name):
        """create custom playlist"""
        self.json_data = {
            "playlist_id": self.youtube_id,
            "playlist_active": False,
            "playlist_name": name,
            "playlist_last_refresh": int(datetime.now().timestamp()),
            "playlist_entries": [],
            "playlist_type": "custom",
            "playlist_channel": "",
            "playlist_channel_id": "",
            "playlist_description": False,
            "playlist_thumbnail": False,
            "playlist_subscribed": False,
            "playlist_sort_order": "top",
        }
        self.save_to_db()
        self.get_playlist_art()
        return True

    def add_video_to_playlist(self, video_id):
        self.get_from_db()
        video_metadata = self.get_video_metadata(video_id)
        video_metadata["idx"] = len(self.json_data["playlist_entries"])

        if not self.playlist_entries_contains(video_id):
            self.json_data["playlist_entries"].append(video_metadata)
            self.json_data["playlist_last_refresh"] = int(
                datetime.now().timestamp()
            )
            self.set_playlist_thumbnail()
            self.save_to_db()
        return True

    def remove_playlist_from_video(self, video_id):
        """Remove membership from ordered playlist entries."""
        PlaylistEntry.objects.filter(
            playlist_id=self.youtube_id, video_id=video_id
        ).delete()

    def move_video(self, video_id, action, hide_watched=False, user_id=None):
        """move video within custion playlist based on action"""
        self.get_from_db()
        video_index = self.get_video_index(video_id)
        playlist = self.json_data["playlist_entries"]
        item = playlist[video_index]
        playlist.pop(video_index)
        if action == "remove":
            self.remove_playlist_from_video(item["youtube_id"])
        else:
            if action == "up":
                while True:
                    video_index = max(0, video_index - 1)
                    if (
                        not hide_watched
                        or video_index == 0
                        or (
                            not self.get_video_is_watched(
                                playlist[video_index]["youtube_id"], user_id
                            )
                        )
                    ):
                        break
            elif action == "down":
                while True:
                    video_index = min(len(playlist), video_index + 1)
                    if (
                        not hide_watched
                        or video_index == len(playlist)
                        or (
                            not self.get_video_is_watched(
                                playlist[video_index - 1]["youtube_id"],
                                user_id,
                            )
                        )
                    ):
                        break
            elif action == "top":
                video_index = 0
            else:
                video_index = len(playlist)
            playlist.insert(video_index, item)
        self.json_data["playlist_last_refresh"] = int(
            datetime.now().timestamp()
        )

        for i, item in enumerate(playlist):
            item["idx"] = i

        self.set_playlist_thumbnail()
        self.save_to_db()

        return True

    def del_video(self, video_id):
        playlist = self.json_data["playlist_entries"]

        i = 0
        while i < len(playlist):
            if video_id == playlist[i]["youtube_id"]:
                playlist.pop(i)
                self.set_playlist_thumbnail()
                i -= 1
            i += 1

    def get_video_index(self, video_id):
        for i, child in enumerate(self.json_data["playlist_entries"]):
            if child["youtube_id"] == video_id:
                return i
        return -1

    def playlist_entries_contains(self, video_id):
        return (
            len(
                list(
                    filter(
                        lambda x: x["youtube_id"] == video_id,
                        self.json_data["playlist_entries"],
                    )
                )
            )
            > 0
        )

    def get_video_is_watched(self, video_id, user_id):
        return VideoWatch.objects.filter(
            account_id=user_id, video_id=video_id
        ).exists()

    def set_playlist_thumbnail(self):
        playlist = self.json_data["playlist_entries"]
        self.json_data["playlist_thumbnail"] = False

        for video in playlist:
            url = ThumbManager(video["youtube_id"]).vid_thumb_path()
            if url is not None:
                self.json_data["playlist_thumbnail"] = url
                break
        self.get_playlist_art()

    def get_video_metadata(self, video_id):
        video = video_index.YoutubeVideo(video_id)
        video.get_from_db()
        video_json_data = {
            "youtube_id": video.json_data["youtube_id"],
            "title": video.json_data["title"],
            "uploader": video.json_data["channel"]["channel_name"],
            "idx": 0,
            "downloaded": "date_downloaded" in video.json_data
            and video.json_data["date_downloaded"] > 0,
        }
        return video_json_data
