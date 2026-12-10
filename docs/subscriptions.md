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

*Follow all* (`POST /api/channel/follow-all/`, every account) follows every indexed channel. *Subscribe all*
(`POST /api/channel/subscribe-all/`, administrators) subscribes every unsubscribed channel that is not marked gone,
with the global default preset; it accepts no preset, because a rolling window for all channels would delete most of
an imported library. `GET` on both returns what they cover. A subscribed channel without a tab list looks its tabs
up with its first check.

## Watched state

Watched state belongs to each account, and marking a video as watched never deletes it. A video leaves the library
when a channel's rolling window prunes it, when someone deletes it, or when a filesystem rescan finds its media file
missing and no account has watch history for it.

## Channel presets

Presets are shortcuts over a channel's overrides; the preset a channel shows is derived from its stored overrides, so
the channel stores no preset of its own.

- **Archive all**: no `rolling_window_size`; every regular video is queued once through the normal queue (the ignore
  list and Auto download apply; Shorts and live streams are not queued). Later checks keep picking up uploads at the
  regular-video page size.
- **Keep latest N**: sets `rolling_window_size` (default 30). The channel's Settings tab prefills 30 and saves 30 for a
  blank field; only Reset turns the window off.
- **Custom**: changes no override and is edited in the channel's Settings tab (administrators). Any override
  besides the window shows the channel as Custom.

The application settings `subscriptions.default_preset` and `subscriptions.default_keep_latest` (default 30)
apply to subscriptions made without an explicit preset, from the Downloads page or the API. The default never opens
a window over a channel that already has overrides or, for Keep latest, downloaded videos. Approving a channel request
stores the administrator's preset on the request; it applies once the channel is indexed.

## Title filters

Administrators can open **Filter & Ignore** on a channel to preview a pattern against archived, pending and ignored
titles. **Save Filter** applies the rule to future downloads. **Save Filter & Apply** also lists the matching archived
videos for confirmation. Confirming deletes their media and adds them to the ignore queue. For channels with more
than 10,000 distinct titles, the preview shows a partial list and only saving the filter is available.

Filters use PCRE2 with Unicode character properties. For example, `(?i)boat` finds “Boat” anywhere in a title.
Verbose patterns with `(?x)` and named groups such as `(?P<word>...)` are supported. When checking a pattern
inherited from an older server, review its highlights before applying it. PCRE2's `\w` includes combining marks,
and `\z` requires the absolute end of the title. A filter the matcher cannot evaluate leaves its download pending.

## Rolling window

Set the channel override `channel_overwrites.rolling_window_size` to a whole number N from 1 to 2147483647 to keep
the newest N regular videos; N is also the regular-video page size of the channel's checks. The check trusts the
newest-first order of YouTube's Videos tab; it reads no full-channel metadata and makes no request per video.

Set it to `null` to turn the rolling window off; this does not bring back videos it already deleted. A regular-video
page size of `0` turns it off as well. The window belongs to the subscription: an unsubscribed channel keeps its
stored window, but nothing is deleted until it is subscribed again. Existing check and download schedules stay in
control; turning the window on creates no schedule. Ignored videos and the channel's title filter stay respected.
Shorts and live streams are never touched.

**Warning:** A rolling window deletes older regular videos of the channel, including watched, unwatched and manually
downloaded videos already in your library. Keep separate backups of videos you want to preserve.

After channel checks and successful download batches, one bounded query fetches the IDs of the newest N regular
videos. A failed or empty query skips pruning, and so do pending regular downloads (queued playlist videos outside the
window do not). A failed download stays pending with its error until someone handles it; the queue skips it, so it
does not postpone pruning either, and the outcome line counts such rows as `errored=N`. Once downloads finish,
archived regular videos outside that set are deleted and added to the ignore list. Unavailable or members-only
entries can leave fewer than N archived videos; nothing replaces them. Pending downloads can briefly leave more than N.

Deleted videos stay ignored until someone un-ignores them, also after the window is turned off. Additions to the
download queue, manual or from channel checks, respect the ignore list; only a subscribed playlist queues a pruned
video again. A filesystem rescan works from the files on disk instead: if a pruned video's file is put back, the rescan
indexes it again and leaves its ignored queue entry as it is.

Playlists protect videos from the window: a regular video in a subscribed playlist or in a custom playlist is never
pruned. The window is still the newest N regular videos of the channel: a pinned video outside them is kept in
addition, and a pinned video among them takes one of the N places like any other. Playlists that are only indexed pin
nothing. Unsubscribing a playlist releases its
videos to the next cleanup.

## Subscribed playlists

The playlists of a subscribed channel that hold an archived video are indexed whenever the channel is refreshed: on
the schedule "Refresh channels and playlists", or with "Refresh channel" in the channel's settings. They appear on
the channel's Playlists tab, where an administrator subscribes to one with its Subscribe button.

Subscribing a playlist downloads every entry; there is no playlist page size. Subscribing queues the whole playlist
at once, and the task notification states how many videos were queued; every later check queues the entries added
since. Archived, pending and ignored entries are skipped. Unavailable, private or members-only entries cannot be
downloaded and leave the playlist short.

Each ignored queue entry records why it is ignored: `rolling_window` (pruned by a channel's window),
`title_filter` (the channel's auto-ignore filter), `members_only` (a members-only video, shown as "Members-only"; a
later lookup with a YouTube cookie can bring it back) or no reason (ignored by a user). A subscribed playlist queues its entries again that only the rolling window ignored; once downloaded they are
pinned by the playlist and survive the window. User and title-filter ignores stay skipped, and channel checks keep
skipping window ignores, so videos outside the window are not downloaded again. Changing an entry's status by hand
makes it a user decision and drops the reason. Entries ignored before reasons existed count as user ignores;
un-ignore them by hand to let a playlist restore them.

Administrators find a channel's ignored entries on its **Filter & Ignore** tab, grouped by reason. Entries ignored by
hand are listed one by one, each with **Add to queue** and **Forget**. Rolling window, Members-only and Title filter
show their count and what the reason means; their entries, with the same actions, sit in a closed list below.
Settings → Downloads → Ignored videos counts all ignored entries, by reason and by channel, and links each channel to
its tab. A channel that is not indexed yet has no page, so its ignored entries are listed right there behind its name, with
the same actions; entries stored without a channel are listed under "Unknown channel". The Downloads page shows only what waits to download; ignoring a pending entry there moves it to its
channel's list. Deleting a channel forgets its queue entries, pending and ignored.

## Podcast detection

Podcast detection (Settings → Downloads → Subscriptions, off by default) uses YouTube's own label: the playlists a
creator lists on the channel's Podcasts tab. Each channel check, and one pass after you turn the setting on, reads
that tab and its playlists, stores the result with the channel, and marks the channel's archived videos in them as
podcasts; videos archived later get the mark when they are indexed. A channel without the tab marks nothing, and a
failed lookup keeps the previous marks. While the setting is on, channel pages show a Podcasts tab, and the Videos,
Live streams and Shorts tabs leave podcasts out. Downloads, title filters and rolling windows are unchanged.

## Existing media

A new server can index an existing media folder: Rescan filesystem (Settings → System → Library) reads the layout
`<channel_id>/<video_id>.mp4`, using the archive metadata embedded in each file first and YouTube as the fallback.
