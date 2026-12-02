# Import an existing media library

Migration rebuilds the library from media files through the filesystem rescan.

## Supported layout

```
<media dir>/<channel_id>/<video_id>.mp4
<media dir>/<channel_id>/<video_id>.<language>.vtt
```

Rescan uses the upstream media layout and reads matching WebVTT files when present. Rescan leaves media and subtitle files unchanged.

For each new or relocated video:

1. Read the current MP4 archive block or one of the older archive blocks. Restore missing thumbnails from the MP4 cover. Older blocks can also restore channel artwork, regular playlists and subtitle search fragments. Embedded user state is ignored.
2. If the block is missing or unreadable, look up the video on YouTube via yt-dlp. The returned video and channel must match the file's path.

Files that satisfy neither are left untouched and listed in the report.

## What is lost

Not migrated; export from upstream first if needed and restore by hand:

- watch state and progress (embedded `watched` is ignored; watch state is per account now)
- ignore queue and download queue
- playlists that are not embedded (custom playlists, subscribed playlists)
- application and user settings, schedules, cookies, API tokens
- channel subscriptions and per-channel overwrites
- videos without embedded metadata that were removed from YouTube (not indexed)

Imported channels are **unsubscribed**, have **no overwrites and no rolling window**, and the rescan starts **no download and no queue entry**. All of them appear on the *Channels* page, but nobody follows them yet, so the home page stays empty until step 7.

## Steps

1. Back up media and the upstream database. A read-only media mount is enough for the rescan.
2. Start a fresh fork instance (PostgreSQL 18, own database and cache volume). Mount the media directory as `APP_MEDIA_DIR` (`/youtube`). Never reuse the upstream cache or database.
3. Sign in as admin. Optionally set `sleep_interval` in settings; every remote lookup waits that long.
4. Start the rescan with `ignore_error` to continue past files with missing metadata.
5. Watch the task log. The run ends with `N files could not be indexed, untouched.` plus one line per file with its reason (`no embedded metadata`, `unreadable embedded metadata`, `not available on YouTube`). The same text is in the server log, prefixed `[scanner]`.
6. Restore or repair the listed files and rescan. Entries already indexed at the same path are checked for missing cached covers and WebVTT indexes.
7. On the *Channels* page, *Follow all* adds every channel to your own library and downloads nothing. *Subscribe all* (admin) also starts the regular checks for new uploads. It keeps the imported videos. With the default preset *Archive all* it queues the back catalogue of every channel. Other accounts use *Follow all* themselves.

## Trigger

Admin only. Token from `GET /api/appsettings/token/` (or the session cookie in the UI):

```sh
curl -X POST "$APP_HOST/api/appsettings/rescan-filesystem/" \
  -H "Authorization: Token $TOKEN" -H "Content-Type: application/json" \
  -d '{"ignore_error": true}'
```

Returns `{"task_id": ..., "status": "PENDING", "task_name": "rescan_filesystem"}`. The UI button does the same (*Settings → System → Rescan filesystem*).

Without the API, inside the container (runs synchronously in the shell, no task log, output on stdout):

```sh
python manage.py shell -c '
from appsettings.src.filesystem import Scanner
s = Scanner(ignore_error=True); s.scan(); s.apply()
print(s.build_message())'
```

The rescan removes index entries for missing files when they have no watch history. Relocated files keep their existing watch history and playlist membership.
