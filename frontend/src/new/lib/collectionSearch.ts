import { create } from 'zustand';
import type { VideoType } from '../../pages/Home';
import type { PlaylistType } from '../../api/loader/loadPlaylistById';
import { shownBooks, type BookSummary } from './audiobooks';
import NewRoutes from '../routes';

export type SearchScope =
  | 'video'
  | 'channel'
  | 'playlist'
  | { kind: 'books'; books: BookSummary[] }
  | { kind: 'channelVideos'; items: VideoType[] }
  | { kind: 'channelPlaylists'; items: PlaylistType[] }
  | { kind: 'playlistVideos'; items: PlaylistType['playlist_entries'] };

const names = {
  video: 'videos',
  channel: 'channels',
  playlist: 'playlists',
  books: 'audiobooks',
  channelVideos: 'videos on this page',
  channelPlaylists: 'playlists on this page',
  playlistVideos: 'this playlist',
};

const titles = {
  video: 'Videos',
  channel: 'Channels',
  playlist: 'Playlists',
  books: 'Audiobooks',
  channelVideos: 'Videos on This Page',
  channelPlaylists: 'Playlists on This Page',
  playlistVideos: 'This Playlist',
};

export function scopeLabel(scope: SearchScope, heading = false) {
  return 'Search ' + (heading ? titles : names)[typeof scope === 'string' ? scope : scope.kind];
}

export const useCollectionSearch = create<{ scope?: SearchScope; trigger?: HTMLButtonElement }>(
  () => ({}),
);

// A local scope must never fall back to an archive request, even when it has no matches.
export function archiveQuery(scope: SearchScope | undefined, query: string) {
  if (typeof scope === 'object' || !query) return '';
  return scope ? scope + ': ' + query : query;
}

export function localMatches(scope: Exclude<SearchScope, string>, query: string) {
  if (!query) return [];
  const words = query.toLocaleLowerCase().split(/\s+/);
  const matches = (value: string) => words.every(word => value.toLocaleLowerCase().includes(word));
  switch (scope.kind) {
    case 'books':
      return shownBooks(scope.books, { filter: 'all', sort: 'title', query }).map(bookMatch);
    case 'channelPlaylists':
      return scope.items
        .filter(p => matches(p.playlist_name))
        .map(p => ({
          title: p.playlist_name,
          detail: p.playlist_channel,
          href: NewRoutes.Playlist(p.playlist_id),
        }));
    case 'channelVideos':
      return scope.items
        .filter(v => matches(v.title))
        .map(v => ({
          title: v.title,
          detail: v.channel.channel_name,
          href: NewRoutes.Video(v.youtube_id),
        }));
    case 'playlistVideos':
      return scope.items
        .filter(v => v.downloaded && matches(v.title))
        .map(v => ({ title: v.title, detail: v.uploader, href: NewRoutes.Video(v.youtube_id) }));
  }
}

export function bookMatch(book: BookSummary) {
  return {
    title: book.title,
    detail: [book.author, book.narrator, book.series].filter(Boolean).join(' · '),
    href: NewRoutes.Audiobooks + '?book=' + book.id,
  };
}
