# Subscriptions and channels

## Subscribe, follow and request

An administrator **subscribes** to a channel or playlist: the server checks it for new uploads and downloads them.
Every account **follows** channels: a followed channel appears in that account's library, and following downloads
nothing. A regular user who wants a channel that is not indexed yet **requests** it; an administrator approves or
rejects the request, and once the channel is indexed every requester follows it.

The Channels page lists every indexed channel for every account, each with its own Follow state. The saved
`show_followed_only` preference (API `GET /api/channel/?followed=true`) narrows it to the account's follows. Other
library lists, feeds and statistics show only followed channels, for administrators too; channel pages, search,
video details and the download queue (with its statistics) show everything to administrators.

Subscribing a channel that was not subscribed makes the subscribing administrator follow it; unfollowing afterwards
sticks. Subscribing a playlist makes the subscribing administrator follow its owner channel when that channel is
indexed, so a subscribed playlist of an unsubscribed channel stays in the administrator's playlist list. Approving
another account's request does not make the approving administrator follow the channel. Migrations `channel.0010`
and `channel.0011` made every administrator follow, once, each channel subscribed at that time and each indexed
owner of a subscribed playlist.

*Follow All* (`POST /api/channel/follow-all/`, every account) follows every indexed channel. *Subscribe All*
(`POST /api/channel/subscribe-all/`, administrators) subscribes every unsubscribed channel that is not marked gone,
with the global default preset; it accepts no preset, because a rolling window for all channels would delete most of
an imported library. `GET` on both returns what they cover. A subscribed channel without a tab list looks its tabs
up with its first check. Subscribe All counts channels with a stored Keep Latest setting in `with_window`.
A channel with both windows counts once. Resubscribing can resume deletion of older regular videos, Shorts or both.

## Watched state

Watched state belongs to each account, and marking a video as watched never deletes it. A video leaves the library
when a channel's rolling window prunes it, when someone deletes it, or when a filesystem rescan finds its media file
missing and no account has watch history for it.

## Channel presets

Presets are shortcuts over a channel's overrides; the preset a channel shows is derived from its stored overrides, so
the channel stores no preset of its own.

- **Keep Everything** (`archive_all`): no `rolling_window_size`; every regular video is queued once through the normal
  queue (the ignore list and Auto Download apply; Shorts and live streams are not queued). Later checks keep picking up
  uploads at the regular-video page size.
- **Keep Latest N** (`keep_latest`): sets `rolling_window_size` (default 30).

These presets affect regular videos only. They leave any saved Shorts window in place.
The Subscribe and Approve menus offer Keep Everything and Keep Latest 30. The API still accepts the retired `custom`
preset, which changes no override, and the API still reports a channel with other overrides as `custom`.

Administrators can save two independent choices on a YouTube channel's **Settings** tab.

- **Keep Videos** offers Keep Everything or Keep the latest N regular videos.
- **Keep Shorts** offers Keep All Downloaded Shorts (the default) or Keep the latest N Shorts.
  When Shorts are off, the saved number stays visible. Turn on Shorts in **Download Settings for This Channel**
  to use that number again.

Each group has its own **Save** button. Before saving, the server counts what will change with
`GET /api/channel/{id}/retention/?type=shorts&keep_latest=N`. Pass `type` in the query for GET and in the JSON
body for POST. Both accept `videos` (the default) or `shorts`. Any other value returns 400, as does asking for
Shorts on a catalog channel or library series. An empty `keep_latest` on GET previews clearing the limit. Send `null` on POST to clear it.

- A window counts only uploads of its type outside it. The preview reports existing media files (`delete_count`),
  archive entries whose files are gone (`missing_count`) and pending downloads that would leave the queue
  (`queued_count`). Only deleting files opens a confirmation. It shows the queue count too. The `confirmation`
  digest covers the upload type, the window size, the IDs of the archive entries to delete and whether their files exist.
  Queue changes do not affect it.
- Saving a window (`POST /api/channel/{id}/retention/` with `keep_latest` and `confirmation`) recounts under the
  channel row lock. If the archive entries or their file presence changed, the server returns 409 and changes
  nothing. Otherwise it saves the window and removes the confirmed archive entries and the currently eligible
  downloads in one transaction. The response reports files deleted (`deleted`), archive entries removed
  (`removed`), downloads taken off the queue (`dequeued`) and files it could not delete (`failed`). The page
  reports the actual queue removals and any file failures.
- A successful tab listing with no entries lets you preview and save a window without
  removing anything from the archive or queue.
- A failed listing, a channel without the requested tab or a listing with malformed entries returns 502. A file check that fails because
  of permissions or an I/O error returns 500. Both leave the archive and queue untouched. Only a missing path
  counts as a missing file. The save leaves a file that appeared after the recount found it missing.
- Keep Everything counts the listed regular videos that are neither archived, queued nor ignored, confirms that it
  queues them, then clears the regular window and queues those videos.
- Keep All Downloaded Shorts clears only the Shorts window. It needs no confirmation, makes no listing request
  and queues no old Shorts (`queue_count` is 0).

**Download Settings for This Channel** (upload types and their page sizes, playlist indexing, format, SponsorBlock)
start at Use Global Setting and each saves on its own.

Deleting by a window (the save and the cleanup) commits the rows and ignore entries first and unlinks the files after
the commit, so a failed transaction keeps every file. An unlink that fails after the commit leaves an orphan file,
which is logged and listed by the filesystem rescan. Both cleanup paths take the same channel row lock as a save and
recheck the window and recount the uploads under it. A cleanup using the old window deletes nothing after
an administrator clears or resizes it. The save, both cleanup paths and every playlist write (`savePlaylist`, and
the subscribe and custom-playlist edits before their row lock) also take one transaction-scoped advisory lock first,
so a playlist subscribed or extended meanwhile keeps the videos it pins.

The application settings `subscriptions.default_preset` and `subscriptions.default_keep_latest` (default 30)
apply to subscriptions made without an explicit preset, from the Activity page or the API. A stored `custom`
default, which leaves new subscriptions unchanged, shows as No Default until another is chosen. The default never opens
a window over a channel that already has overrides or, for Keep Latest, downloaded videos. Approving a channel request
stores the administrator's preset on the request; it applies once the channel is indexed.

## Title filters

Administrators can open **Filter** on a channel to preview a pattern against archived, pending and ignored
titles. **Save Filter** applies the rule to future downloads. **Save Filter & Apply** also lists the matching archived
videos for confirmation. Confirming deletes their media and adds them to the ignore queue. The title list is paged and
has its own search; the match count and Apply always cover every title of the channel, whatever the search shows.

Settings → Filters → Title Filter holds the global title filter, with the same workbench over the titles of all channels, where the
search also finds channel names. It applies to every channel in addition to the channel's own filter, with no
per-channel exception: a queued video is ignored before download when either filter matches its title. Archived
videos are only deleted through **Save Filter & Apply**.

Filters use PCRE2 with Unicode character properties. For example, `(?i)boat` finds “Boat” anywhere in a title.
Verbose patterns with `(?x)` and named groups such as `(?P<word>...)` are supported. When checking a pattern
inherited from an older server, review its highlights before applying it. PCRE2's `\w` includes combining marks,
and `\z` requires the absolute end of the title. A filter the matcher cannot evaluate leaves its download pending.

## Rolling Window

Each window accepts an integer N from 1 to 2.147.483.647 in `channel_overwrites`. A missing key or `null` leaves
that window off. Turning it off does not restore deleted files.

| Upload type | Window | Channel page size | Global page size |
| --- | --- | --- | --- |
| Regular videos | `rolling_window_size` | `subscriptions_channel_size` | `subscriptions.channel_size` |
| Shorts | `rolling_window_shorts_size` | `subscriptions_shorts_channel_size` | `subscriptions.shorts_channel_size` |

A window runs only while the channel is subscribed and the upload type is on. The channel page size overrides the
global one. An effective size of 0 suspends checks and removals for that type without clearing N. Otherwise N
replaces that type's page size for checks. Existing schedules still apply. Live streams have no window.

**Warning** — An active window deletes older uploads of its type, including watched, unwatched and manually
downloaded files. Keep separate backups of anything you want to preserve.

On ordinary YouTube channels each window uses the newest-first order of its own tab. The first N positions include
uploads already archived, queued or ignored. A full channel read checks the window before each extraction and again
under the channel row lock when queueing the result. Reaching N on one tab leaves the others alone. Direct links
and playlists in the same batch keep their own results.

Saving removes pending downloads of the selected type outside the window, including manual additions and failed
downloads. Subscribed and custom playlists protect their entries. A running download keeps its lease and finishes.
The usual cleanup can prune it afterwards. Removing a pending download also removes its queue entry and run
membership without creating an ignore entry. Existing ignores stay in place.

Before starting a download the worker checks the corresponding window. It makes one bounded lookup per channel,
type and window size during the run. A failed, empty or invalid lookup lets downloads proceed. Cleanup makes a fresh
lookup at the end of the run so it sees changes to the window during downloads. Catalog sources and library series
keep their own ranking rules and still return 409 while regular downloads that block their cleanup are queued.

After channel checks and successful download batches, cleanup uses the newest N IDs from each enabled tab.
A failed, empty or invalid lookup skips only that tab. Pending downloads postpone cleanup only for their own type,
except for pinned uploads outside the window and failed downloads. The outcome line counts failed rows as
`errored=N`. Cleanup deletes archived uploads outside their window and adds them to the ignore list with reason
`rolling_window`. Unavailable or members-only entries can leave fewer than N archived uploads. Pending downloads
can briefly leave more than N.

Deleted videos stay ignored until someone un-ignores them, also after the window is turned off. Additions to the
download queue, manual or from channel checks, respect the ignore list; only a subscribed playlist queues a pruned
video again. A filesystem rescan works from the files on disk instead: if a pruned video's file is put back, the rescan
indexes it again and leaves its ignored queue entry as it is.

Playlists protect videos from the window: a regular video or Short in a subscribed or custom playlist is never
pruned. Each window still counts the newest N uploads of its type — a pinned video outside them is kept in
addition, and a pinned video among them takes one of the N places like any other. Playlists that are only indexed pin
nothing. Unsubscribing a playlist releases its
videos to the next cleanup.

## Subscribed playlists

The playlists of a subscribed channel that hold an archived video are indexed whenever the channel is refreshed: on
the schedule "Refresh Channels and Playlists", or with "Refresh Channel" in the channel's settings. They appear on
the channel's Playlists tab, where an administrator subscribes to one with its Subscribe button.

Subscribing a playlist downloads every entry; there is no playlist page size. Subscribing queues the whole playlist
at once, and the task notification states how many videos were queued; every later check queues the entries added
since. Archived, pending and ignored entries are skipped. Unavailable, private or members-only entries cannot be
downloaded and leave the playlist short.

Each ignored queue entry records why it is ignored: `rolling_window` (pruned by a channel's window),
`title_filter` (the channel's auto-ignore filter), `global_title_filter` (the global title filter), `members_only` (a members-only video, shown as "Members-Only"; a
later lookup with a YouTube cookie can bring it back) or no reason (ignored by a user). A subscribed playlist queues its entries again that only the rolling window ignored; once downloaded they are
pinned by the playlist and survive the window. User and title-filter ignores stay skipped, and channel checks keep
skipping window ignores, so videos outside the window are not downloaded again. Changing an entry's status by hand
makes it a user decision and drops the reason. Entries ignored before reasons existed count as user ignores;
un-ignore them by hand to let a playlist restore them.

Administrators find a channel's ignored entries on its **Ignored Videos** tab, grouped by reason. Entries ignored by
hand are listed one by one, each with **Add to Queue** and **Forget**. Global Filter, Channel Filter, Rolling Window
and Members-Only show their count and what the reason means; their entries, with the same actions, sit in a closed
list below. Settings → Filters → Ignored Videos shows the ignored entries of all channels the same way, every group closed at
first, including those of channels that are not indexed yet and so have no page. Both pages have a search: on a
channel it reads that channel's titles, across channels also the channel names. The queue on the Activity page shows only what waits to download; ignoring a pending entry there moves it to its
channel's list. Deleting a channel forgets its queue entries, pending and ignored.

## Podcast Detection

Podcast Detection (Settings → Audio → Podcasts, off by default) uses YouTube's own label: the playlists a
creator lists on the channel's Podcasts tab. Each channel check, and one pass after you turn the setting on, reads
that tab and its playlists, stores the result with the channel, and marks the channel's archived videos in them as
podcasts; videos archived later get the mark when they are indexed. A channel without the tab marks nothing, and a
failed lookup keeps the previous marks. While the setting is on, channel pages show a Podcasts tab, and the Videos,
Live Streams and Shorts tabs leave podcasts out. Downloads, title filters and rolling windows are unchanged.

## Existing media

Rescan Filesystem (Settings → System → Library) reads channel files at
`channels/<channel_id>/<video_id>.mp4` and uses embedded archive IDs to restore series and films.
Keep the MP4 tags intact. The rescan also recognizes older ID-based folders.

Use `/media/series` for a Jellyfin Shows library and `/media/films` for Movies. Episodes live in
`series/<Show>/Season 01/<Show> - S01E06 - <Title>.mp4`. A missing season uses the publication year.
Episodes without a number use the publication date inside that season. Dates and years follow the scheduler’s time zone. Films live in
`films/<Title> (<year>)/<Title> (<year>).mp4`. Metadata refresh updates NFO files in place.
Deleting an episode removes its media, subtitles, artwork and NFO. Shared season and show files
stay until the owner is deleted. Deleting a film removes its folder when empty.

### Move existing series and films

1. Back up the database and media together. A database backup contains paths and metadata only.
   Check the source files and record their sizes by video ID. Apply the server schema migrations first.
2. Wait until the queue is idle, including downloads, imports and filesystem rescans.
   Stop web and worker processes and other writers. Run one maintenance container with the same image,
   user, database settings and mounted media and cache. Keep PostgreSQL running. Inside that container run
   `bun /app/server/src/index.ts move-library` from `/app/server`.
3. Check each reported move or skip. The command renames files within the media filesystem, updates
   subtitle and video paths, and writes missing NFO and artwork files. It leaves empty old folders in place.
   An error gives a nonzero exit status. Resolve the reported problem and rerun before starting the server
   or scanning the library. An interrupted move resumes using the recorded file identity and size.
4. Compare the sizes at the new paths by video ID. Run the command again to verify all rows report
   already named. Restart the server and scan the two Jellyfin libraries.

This command never runs at startup. Channel and audiobook files stay in place.
