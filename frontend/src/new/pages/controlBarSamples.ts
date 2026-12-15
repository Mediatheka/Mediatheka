import loadChannelList from '../../api/loader/loadChannelList';
import loadPlaylistList from '../../api/loader/loadPlaylistList';
import { loadLibrary, type BookSummary } from '../lib/audiobooks';
import { loadVideos } from '../lib/videoList';
import { assertResponse } from '../videoMetadata';

function sampleBooks(cover: string): BookSummary[] {
  return ['The Long Crossing', 'A Field Guide to Sound', 'Winter Light'].map((title, i) => {
    const date = '2026-01-0' + (i + 1);
    const duration = [14400, 10800, 7200][i];
    return {
      id: -(i + 1),
      title,
      author: ['Mira West', 'Jon Ellis', 'Ada Lane'][i],
      narrator: null,
      series: null,
      volume: null,
      year: null,
      language: 'en',
      source_kind: 'video',
      playlist_id: null,
      youtube_title: title,
      channel_name: null,
      follow: false,
      part_order: 'playlist',
      unfinished: false,
      status: 'ready',
      error: null,
      needs_details: false,
      part_count: 1,
      ready_parts: 1,
      skipped_parts: 0,
      duration,
      chapter_count: 3,
      cover_youtube_id: null,
      cover_url: cover,
      created_at: date,
      updated_at: date,
      progress:
        i === 0
          ? null
          : {
              youtube_id: null,
              part: 1,
              position: i === 1 ? 3600 : duration,
              finished: i === 2,
              listened: i === 1 ? 3600 : duration,
              updated_at: date,
            },
    };
  });
}

// Keep illustrative records local to the preview. Never link to synthetic IDs.
export async function samples() {
  const [page, lists, sources, library] = await Promise.all([
    loadVideos({ page: 1 }),
    loadPlaylistList({ page: 1 }),
    loadChannelList(1, null),
    loadLibrary().catch(() => null),
  ]);
  assertResponse(lists);
  assertResponse(sources);
  const videos = page.items;
  const channels = [...(sources.data?.data ?? [])];
  const playlists = [...(lists.data?.data ?? [])];
  const source = channels[0] ?? videos[0]?.channel;
  if (source) {
    for (const name of ['Studio Notes', 'The Night Shift']) {
      if (channels.length >= 3) break;
      channels.push({
        ...source,
        channel_id: 'sample-' + channels.length,
        channel_name: name,
        channel_followed: channels.length === 1,
        channel_subscribed: false,
        channel_last_refresh: '2026-01-0' + (channels.length + 1),
      });
    }
  }
  const first = playlists[0];
  if (first) {
    for (const name of ['Weekend watchlist', 'Behind the scenes']) {
      if (playlists.length >= 3) break;
      const custom = playlists.length === 1;
      playlists.push({
        ...first,
        playlist_name: name,
        playlist_id: 'sample-' + playlists.length,
        playlist_type: custom ? 'custom' : 'regular',
        playlist_subscribed: false,
        playlist_channel: custom ? '' : first.playlist_channel,
        playlist_last_refresh: '2026-01-0' + playlists.length,
        playlist_entries: videos.slice(0, custom ? 5 : 3).map((v, idx) => ({
          youtube_id: v.youtube_id,
          title: v.title,
          uploader: v.channel.channel_name,
          idx,
          downloaded: true,
        })),
      });
    }
  }
  const books = library?.books.length
    ? library.books
    : sampleBooks(videos[0]?.vid_thumb_url ?? '/favicon/logo.svg');
  return { videos, channels, playlists, books };
}
