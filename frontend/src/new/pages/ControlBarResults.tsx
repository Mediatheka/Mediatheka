import { useLoaderData } from 'react-router-dom';
import type { ViewStylesType } from '../../configuration/constants/ViewStyle';
import type { VideoType } from '../../pages/Home';
import { BookRows } from '../components/BookRows';
import { ChannelsList } from '../components/ChannelsList';
import { ContentTable } from '../components/ContentTable';
import { channelRow } from '../components/contentRows';
import { PlaylistList } from '../components/PlaylistList';
import { VideoCollection } from '../components/VideoCollection';
import { duration, shownBooks, listening } from '../lib/audiobooks';
import { progressLabels } from '../lib/collectionQuery';
import { bookSorts } from '../lib/pageSort';
import { searchFilters } from '../lib/searchFilters';
import { LibraryGrid } from './Audiobooks';
import type { samples } from './controlBarSamples';

export type SampleKind = 'videos' | 'channels' | 'playlists' | 'books';
const noop = () => {};
function emptyResults() {
  return (
    <p role="status" className="text-sm text-muted-foreground">
      No matching samples.
    </p>
  );
}

export function useControlBarResults({
  kind,
  view,
  query,
  choice,
  changed,
  by,
  ascending,
  visible,
}: {
  kind: SampleKind;
  view: ViewStylesType;
  query: string;
  choice?: string;
  changed: string[];
  by?: string;
  ascending: boolean;
  visible?: VideoType[];
}) {
  const { channels, playlists, books } = useLoaderData<typeof samples>();
  const { values, clear } = searchFilters(query);
  const term = (by === 'relevance' || by === 'title' ? clear() : query).trim().toLowerCase();
  const matches = (s: string) => s.toLowerCase().includes(term);
  const compare = (a: string, b: string) => (ascending ? 1 : -1) * a.localeCompare(b);
  const subscribed = values.subscribed;
  const include = (active: boolean, sub: boolean) =>
    (!values.active || active === (values.active === 'yes')) &&
    !changed.includes(sub ? 'Subscribed' : 'Unsubscribed') &&
    subscribed !== 'none' &&
    (!subscribed || sub === (subscribed === 'yes'));

  if (kind === 'channels') {
    const items = channels
      .map((channel, i) => ({
        channel,
        count: [62, 14, 35][i % 3],
        size: [21, 48, 7][i % 3] * 1024 ** 3,
        seconds: [8400, 21600, 42800][i % 3],
      }))
      .filter(
        ({ channel: c }) =>
          matches(c.channel_name) &&
          include(c.channel_active, c.channel_subscribed) &&
          (!changed.includes('Following') || c.channel_followed),
      );
    if (by === 'relevance' && ascending) items.reverse();
    const shown = items
      .sort((a, b) =>
        by === 'videos'
          ? (ascending ? 1 : -1) * (a.count - b.count)
          : by === 'refreshed'
            ? compare(a.channel.channel_last_refresh, b.channel.channel_last_refresh)
            : by === 'relevance'
              ? 0
              : compare(a.channel.channel_name, b.channel.channel_name),
      )
      .slice(0, 3);
    return !shown.length ? (
      emptyResults()
    ) : view === 'table' ? (
      <ContentTable
        kind="Channel"
        rows={shown.map(({ channel, count, size, seconds }) =>
          channelRow(
            channel,
            {
              total_items: { value: count },
              total_size: { value: size },
              total_duration: { value: seconds, value_str: duration(seconds) },
            },
            null,
          ),
        )}
      />
    ) : (
      <ChannelsList channels={shown.map(i => i.channel)} view={view} refresh={noop} />
    );
  }
  if (kind === 'playlists') {
    const shown = (by === 'relevance' && ascending ? [...playlists].reverse() : playlists)
      .filter(
        p =>
          matches(p.playlist_name) &&
          include(p.playlist_active, p.playlist_subscribed) &&
          (!choice || choice === 'All' || (choice === 'Custom') === (p.playlist_type === 'custom')),
      )
      .sort((a, b) =>
        by === 'videos'
          ? (ascending ? 1 : -1) * (a.playlist_entries.length - b.playlist_entries.length)
          : by === 'refreshed'
            ? compare(a.playlist_last_refresh, b.playlist_last_refresh)
            : by === 'channel'
              ? compare(a.playlist_channel, b.playlist_channel)
              : by === 'relevance'
                ? 0
                : compare(a.playlist_name, b.playlist_name),
      )
      .slice(0, 3);
    return shown.length ? (
      <PlaylistList playlists={shown} view={view} refresh={noop} />
    ) : (
      emptyResults()
    );
  }
  if (kind === 'books') {
    const [sort, , order] = bookSorts.find(([key]) => key === by) ?? bookSorts[0];
    const sorted = shownBooks(
      books.filter(book => !changed.includes(progressLabels[listening(book)])),
      {
        filter: 'all',
        sort,
        query: term,
      },
    );
    if (ascending !== (order === 'asc')) sorted.reverse();
    const shown = sorted.slice(0, 3);
    return !shown.length ? (
      emptyResults()
    ) : view === 'grid' ? (
      <LibraryGrid books={shown} onOpen={noop} onResume={noop} />
    ) : (
      <BookRows books={shown} view={view} onOpen={noop} onResume={noop} />
    );
  }
  return visible?.length ? (
    <VideoCollection videos={visible} view={view} refresh={noop} />
  ) : (
    emptyResults()
  );
}
