# Migrate from upstream TubeArchivist (Elasticsearch)

The fork never reads the upstream database. Migration indexes the media files again through the filesystem rescan.

## Supported layout

```
<media dir>/<channel_id>/<video_id>.mp4
```

This is the upstream layout. Other files are ignored: `.mp4` files only, hidden entries, and non-directories at the top level. Subtitle files are not read from disk; embedded subtitles are restored from the MP4.

Per file, in this order (with `prefer_local`; without it the two steps swap):

1. Embedded `ta` metadata written by upstream *Embed metadata* (`add_metadata` full mode). Channel, video, subtitles, artwork and playlist entries are restored. Embedded user state is ignored.
2. Otherwise YouTube, via yt-dlp. Needs the video to still exist.

Files that satisfy neither are left untouched and listed in the report.

## What is lost

Not migrated; export from upstream first if needed and restore by hand:

- watch state and progress (embedded `watched` is ignored; watch state is per account now)
- ignore queue and download queue
- playlists that are not embedded (custom playlists, subscribed playlists)
- application and user settings, schedules, cookies, API tokens
- channel subscriptions and per-channel overwrites
- videos without embedded metadata that were removed from YouTube (not indexed)

Imported channels are **unsubscribed**, have **no overwrites and no rolling window**, and the rescan starts **no download and no queue entry**. Subscribe a channel afterwards if you want new uploads.

## Steps

1. Back up media and the upstream database. Keep upstream stopped, or mount the media read-write only into the fork.
2. Start a fresh fork instance (PostgreSQL 18, own database and cache volume). Mount the media directory as `TA_MEDIA_DIR` (`/youtube`). Never reuse the upstream cache or database.
3. Sign in as admin. Optionally set `sleep_interval` in settings; every remote lookup waits that long.
4. Start the rescan with `prefer_local` and `ignore_error` (below).
5. Watch *Settings → Actions* / the task log. The run ends with `N files could not be indexed, untouched.` plus one line per file with its reason (`no embedded metadata`, `unreadable embedded metadata`, `not available on YouTube`). The same text is in the server log, prefixed `[scanner]`.
6. Fix the listed files (re-embed or restore from backup) or accept the loss, then rescan again: already indexed files are skipped.

## Trigger

Admin only. Token from `GET /api/appsettings/token/` (or the session cookie in the UI):

```sh
curl -X POST "$TA_HOST/api/appsettings/rescan-filesystem/" \
  -H "Authorization: Token $TOKEN" -H "Content-Type: application/json" \
  -d '{"ignore_error": true, "prefer_local": true}'
```

Returns `{"task_id": ..., "status": "PENDING", "task_name": "rescan_filesystem"}`. Both fields are required. The UI button does the same (*Settings → Actions → Rescan filesystem*).

Without the API, inside the container (runs synchronously in the shell, no task log, output on stdout):

```sh
python manage.py shell -c '
from appsettings.src.filesystem import Scanner
s = Scanner(ignore_error=True, prefer_local=True); s.scan(); s.apply()
print(s.build_message())'
```

Scanner also deletes index entries whose file is gone (`to_delete`); on a fresh database there are none. The rescan queues a thumbnail check afterwards (task only).
