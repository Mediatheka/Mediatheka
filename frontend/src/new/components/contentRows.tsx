import type { ReactNode } from 'react';
import type { Row, Column } from './ContentTable';
import type loadChannelAggs from '../../api/loader/loadChannelAggs';
import type { VideoType } from '../../pages/Home';
import type { ChannelType } from '../../pages/Channels';
import type { PlaylistType } from '../../api/loader/loadPlaylistById';
import { countOf } from '../lib/plural';
import { isoDateTime } from '../lib/settingsApplication';
import humanFileSize, { humanBitrate } from '../../functions/humanFileSize';
import { publishedAt } from '../lib/videoMetadata';
import { duration, isoDate } from '../videoMetadata';
import { TypeBadge } from './TypeBadge';
import { SourceBadges, SourceLine } from './SourceBadges';
function timestamp(value: string) {
  const time = Date.parse(value);
  return Number.isFinite(time) ? time : undefined;
}

function refreshed(value: string): Column {
  const [date, time] = isoDateTime(value).split(' ');
  return ['Last Refreshed', date, time ?? '', timestamp(value)];
}

export function videoRow(video: VideoType, actions: ReactNode): Row {
  const picture = video.streams?.find(s => s.type === 'video');
  const audio = video.streams?.find(s => s.type === 'audio');
  return {
    id: video.youtube_id,
    title: video.title,
    subtitle: video.channel.channel_name,
    image: video.vid_thumb_url,
    badge: <TypeBadge type={video.vid_type} />,
    extra: <SourceLine item={video} />,
    columns: [
      [
        'Published',
        video.published ? (
          <time dateTime={video.published}>{publishedAt(video.published)}</time>
        ) : (
          '—'
        ),
        video.date_downloaded ? 'Saved ' + isoDate(video.date_downloaded) : '',
        timestamp(video.published),
      ],
      [
        'Duration',
        duration(video.player.duration),
        humanFileSize(video.media_size),
        video.player.duration,
      ],
      [
        'Picture',
        picture?.width && picture.height ? picture.width + ' × ' + picture.height : '—',
        [picture?.codec, picture?.bitrate ? humanBitrate(picture.bitrate) : null]
          .filter(Boolean)
          .join(' · '),
        picture?.width && picture.height ? picture.width * picture.height : undefined,
      ],
      [
        'Audio',
        audio?.codec || '—',
        audio?.bitrate ? humanBitrate(audio.bitrate) : '—',
        audio?.codec || undefined,
      ],
    ],
    actions,
    actionOrder: Number(video.player.watched),
  };
}

export function playlistRow(playlist: PlaylistType, actions: ReactNode): Row {
  const subscribed = playlist.playlist_subscribed;
  const custom = playlist.playlist_type === 'custom';
  const entries = playlist.playlist_entries ?? [];
  const archived = entries.filter(item => item.downloaded).length;
  return {
    id: playlist.playlist_id,
    title: playlist.playlist_name,
    subtitle: custom ? 'Custom Playlist' : playlist.playlist_channel,
    image: playlist.playlist_thumbnail || '/img/default-playlist-thumb.jpg',
    columns: [
      refreshed(playlist.playlist_last_refresh),
      [
        'Contents',
        countOf(entries.length, 'video', 'videos'),
        entries.length ? Math.round((100 * archived) / entries.length) + '% archived' : 'Empty',
        entries.length,
      ],
      [
        'Archive',
        archived.toLocaleString() + ' archived',
        (entries.length - archived).toLocaleString() + ' missing',
        archived,
      ],
      [
        'Source',
        custom ? 'Custom' : playlist.playlist_active ? 'Active' : 'Deactivated',
        custom ? 'Local' : subscribed ? 'Subscribed' : 'Not Subscribed',
        custom ? 'Custom' : playlist.playlist_active ? 'Active' : 'Deactivated',
      ],
    ],
    actions,
    actionOrder: Number(subscribed),
  };
}

export type Stats = Awaited<ReturnType<typeof loadChannelAggs>>['data'] | null;

export function channelRow(
  channel: ChannelType,
  stats: Stats | undefined,
  actions: ReactNode,
): Row {
  const following = !!channel.channel_followed;
  const subscribed = channel.channel_subscribed;
  const unavailable = stats === null ? 'Unavailable' : 'Loading…';
  const count = stats?.total_items.value;
  return {
    id: channel.channel_id,
    title: channel.channel_name,
    subtitle: following ? 'Following' : 'Not Following',
    image: channel.channel_thumb_url,
    ...(channel.source ? { badge: <SourceBadges item={channel} /> } : {}),
    columns: [
      refreshed(channel.channel_last_refresh),
      [
        'Library',
        count === undefined ? unavailable : countOf(count, 'video', 'videos'),
        stats?.total_duration.value_str ?? '',
        count,
      ],
      [
        'Storage',
        stats ? humanFileSize(stats.total_size.value) : unavailable,
        stats && count ? humanFileSize(stats.total_size.value / count) + ' per video' : '',
        stats?.total_size.value,
      ],
      [
        'Source',
        channel.channel_active ? 'Active' : 'Deactivated',
        subscribed ? 'Subscribed' : 'Not Subscribed',
        channel.channel_active ? 'Active' : 'Deactivated',
      ],
    ],
    actions,
    actionOrder: Number(following) * 2 + Number(subscribed),
  };
}
