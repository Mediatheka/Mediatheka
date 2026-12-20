import { searchFilters } from '../lib/searchFilters';
import { archiveRequest } from '../lib/collectionQuery';
import { PlayOverlay } from '../components/PlaybackControl';
import { BookRows } from '../components/BookRows';
import { resumeBook } from '../lib/audiobookPlayer';
import type { BookSummary } from '../lib/audiobooks';
import { SearchExamples } from '../components/SearchFilterBar';
import CollectionToolbar from '../components/CollectionToolbar';
import { useCollection } from '../lib/useCollection';
import { searchSorts } from '../lib/pageSort';
import { ContentHeading } from '../components/ContentHeading';
import { Play } from 'lucide-react';
import { useEffect, useState } from 'react';
import NewRoutes from '../routes';
import { Link, useNavigate } from 'react-router-dom';
import loadSearch, {
  type SearchResultsType,
  type SubtitleResult,
} from '../../api/loader/loadSearch';
import { VideoCollection } from '../components/VideoCollection';
import SearchHighlight from '../components/SearchHighlight';
import VideoQueryRedirect from '../components/VideoQueryRedirect';
import { PlaylistList } from '../components/PlaylistList';
import { ChannelsList } from '../components/ChannelsList';
import { errorMessage, assertResponse } from '../videoMetadata';
import { Button } from '../ui/button';
import { Collection, CollectionImage, CollectionItem } from '../components/Collection';
import { ContentTable } from '../components/ContentTable';
import { LibraryGrid } from './Audiobooks';
import type { ViewStylesType } from '../../configuration/constants/ViewStyle';

export default function Search() {
  const collection = useCollection(searchSorts, { kind: 'archive' });
  const { view, state: sorting } = collection;
  const query = archiveRequest(sorting);
  const { selected: types, explicit, subscription } = searchFilters(sorting.terms);
  const selected =
    subscription === 'none'
      ? []
      : subscription
        ? types.filter(type => type === 'channel' || type === 'playlist')
        : types;
  const [revision, setRevision] = useState(0);
  const [result, setResult] = useState<{ key: string; data?: SearchResultsType; error?: string }>();
  const key = JSON.stringify([query, revision]);
  const current = result?.key === key ? result : undefined;
  useEffect(() => {
    if (!query.trim()) return;
    let active = true;
    const timeout = setTimeout(() => {
      void loadSearch(encodeURIComponent(query))
        .then(response => {
          assertResponse(response);
          if (
            !response.data?.results ||
            (response.data.queryType === 'audiobook' &&
              !Array.isArray(response.data.results.audiobook_results)) ||
            !['video_results', 'channel_results', 'playlist_results', 'fulltext_results'].every(
              field =>
                Array.isArray(response.data?.results[field as keyof SearchResultsType['results']]),
            )
          )
            throw new Error('Invalid search response');
          if (active) setResult({ key, data: response.data });
        })
        .catch(caught => {
          if (active) setResult({ key, error: errorMessage(caught, 'Search failed') });
        });
    }, 300);
    return () => {
      active = false;
      clearTimeout(timeout);
    };
  }, [query, key]);
  const data = current?.data;
  function sorted<T>(items: T[], title: (item: T) => string) {
    if (sorting.by === 'relevance') return sorting.order === 'asc' ? [...items].reverse() : items;
    return [...items].sort(
      (a, b) => title(a).localeCompare(title(b)) * (sorting.order === 'asc' ? 1 : -1),
    );
  }
  const books = sorted(data?.results.audiobook_results ?? [], item => item.title);
  const videos = sorted(data?.results.video_results ?? [], item => item.title);
  const channels = sorted(data?.results.channel_results ?? [], item => item.channel_name);
  const playlists = sorted(data?.results.playlist_results ?? [], item => item.playlist_name);
  const subtitles = sorted(data?.results.fulltext_results ?? [], item => item.title);
  const refresh = () => setRevision(value => value + 1);
  return (
    <div className="space-y-4">
      <title>Mediatheka | Search</title>
      <VideoQueryRedirect />
      <ContentHeading title="Search">
        <SearchExamples onExample={q => collection.write(q)} />
      </ContentHeading>
      <CollectionToolbar collection={collection} />
      {query.trim() && !current && <p role="status">Searching…</p>}
      {current?.error && (
        <p role="alert" className="text-foreground">
          {current.error}
        </p>
      )}
      {data && (
        <>
          {subscription === 'none' ? (
            <p role="status">No subscription states selected.</p>
          ) : (
            explicit && !selected.length && <p role="status">No types selected.</p>
          )}
          {(data.queryType === 'audiobook' ||
            (explicit && selected.includes('audiobook')) ||
            !!data.results.audiobook_results?.length) && (
            <AudiobookResults view={view} key={query} books={books} />
          )}
          {selected.some(value => value === 'video' || value === 'stream' || value === 'short') &&
            ['simple', 'video'].includes(data.queryType) && (
              <section className="space-y-2">
                <VideoCollection
                  toolbar={<h2 className="text-lg font-semibold">Video Results</h2>}
                  view={view}
                  videos={videos}
                  refresh={refresh}
                />
              </section>
            )}
          {!sorting.status &&
            selected.includes('channel') &&
            ['simple', 'channel'].includes(data.queryType) && (
              <section className="space-y-2">
                <h2 className="text-lg font-semibold">Channel and Series Results</h2>
                {!data.results.channel_results.length && <p>No channels or series found.</p>}
                <ChannelsList view={view} channels={channels} refresh={refresh} />
              </section>
            )}
          {selected.includes('playlist') && ['simple', 'playlist'].includes(data.queryType) && (
            <section className="space-y-2">
              <h2 className="text-lg font-semibold">Playlist Results</h2>
              {!data.results.playlist_results.length && <p>No playlists found.</p>}
              <PlaylistList view={view} playlists={playlists} refresh={refresh} />
            </section>
          )}
          {!sorting.status &&
            (data.queryType === 'full' || (!explicit && !subscription)) &&
            ['simple', 'full'].includes(data.queryType) && (
              <section className="space-y-2">
                <h2 className="text-lg font-semibold">Subtitle Results</h2>
                {!data.results.fulltext_results.length && <p>No subtitle matches found.</p>}
                <SubtitleResults view={view} items={subtitles} />
              </section>
            )}
        </>
      )}
    </div>
  );
}

function AudiobookResults({ books, view }: { books: BookSummary[]; view: ViewStylesType }) {
  const navigate = useNavigate();
  const [error, setError] = useState('');
  async function play(book: BookSummary) {
    setError('');
    try {
      if (!(await resumeBook(book.id))) setError(`Nothing of “${book.title}” can play yet.`);
    } catch (caught) {
      setError(errorMessage(caught, 'Playback failed'));
    }
  }
  const props = {
    books,
    onOpen: (book: BookSummary) => navigate(NewRoutes.Audiobooks + '?book=' + book.id),
    onResume: play,
  };
  return (
    <section className="space-y-2">
      <h2 className="text-lg font-semibold">Audiobook Results</h2>
      {error && <p role="alert">{error}</p>}
      {!books.length ? (
        <p>No audiobooks found.</p>
      ) : view === 'grid' ? (
        <LibraryGrid {...props} />
      ) : (
        <BookRows {...props} view={view} />
      )}
    </section>
  );
}

function SubtitleResults({ items, view }: { items: SubtitleResult[]; view: ViewStylesType }) {
  if (!items.length) return null;
  const rows = items.map(item => {
    const href = NewRoutes.VideoAtTimestamp(item.youtube_id, item.subtitle_start);
    const time = item.subtitle_start.split('.')[0] + '–' + item.subtitle_end.split('.')[0];
    const channel = (
      <Link to={NewRoutes.Owner(item.subtitle_channel_id, item.kind)}>{item.subtitle_channel}</Link>
    );
    const title = (
      <Link className="hover:underline" to={href}>
        {item.title}
      </Link>
    );
    const excerpt = <SearchHighlight value={item.subtitle_line} />;
    return { item, href, time, channel, title, excerpt };
  });
  if (view === 'table')
    return (
      <ContentTable
        kind="Subtitle"
        actionLabel="excerpt start"
        rows={rows.map(({ item, href, time, channel, title, excerpt }) => ({
          id: item.subtitle_fragment_id,
          title: item.title,
          link: title,
          image: item.vid_thumb_url,
          subtitle: channel,
          extra: excerpt,
          actionOrder: item.subtitle_start
            .split(':')
            .reduce((seconds, part) => seconds * 60 + Number(part), 0),
          actions: (
            <Button asChild variant="ghost" size="icon-lg" className="rounded-full">
              <Link
                to={href}
                title="Play excerpt"
                aria-label={'Play excerpt from ' + item.title + ' at ' + item.subtitle_start}
              >
                <PlayOverlay compact />
              </Link>
            </Button>
          ),
          columns: [
            ['Time', time, '', item.subtitle_start],
            ['Language', item.subtitle_lang, item.subtitle_source, item.subtitle_lang],
            ['Score', item._score.toLocaleString(), '', item._score],
          ],
        }))}
      />
    );
  const compact = view === 'list';
  return (
    <Collection grid={!compact}>
      {rows.map(({ item, href, time, channel, title, excerpt }) => (
        <CollectionItem
          key={item.subtitle_fragment_id}
          compact={compact}
          media={
            <Link to={href} aria-label={'Play excerpt from ' + item.title}>
              <CollectionImage compact={compact} src={item.vid_thumb_url} />
            </Link>
          }
          title={title}
          metadata={
            <>
              {channel}
              <span>
                {time} · Score {item._score.toLocaleString()}
              </span>
            </>
          }
          actions={
            <Button variant="default" asChild>
              <Link to={href}>
                <Play aria-hidden="true" fill="currentColor" strokeWidth={1} />
                Play excerpt
              </Link>
            </Button>
          }
        >
          {excerpt}
        </CollectionItem>
      ))}
    </Collection>
  );
}
