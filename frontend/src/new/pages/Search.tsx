import { PlayOverlay } from '../components/PlaybackControl';
import { BookRows } from '../components/BookRows';
import { resumeBook } from '../lib/audiobookPlayer';
import type { BookSummary } from '../lib/audiobooks';
import { SearchExamples, SearchFilterBar } from '../components/SearchFilterBar';
import { SortControl, ViewSwitcher } from '../components/CollectionToolbar';
import { usePageSort, searchSorts } from '../lib/pageSort';
import { ContentHeading } from '../components/ContentHeading';
import { SearchIcon, Play } from 'lucide-react';
import { type ReactNode, useEffect, useRef, useState } from 'react';
import NewRoutes from '../routes';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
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
import { Input } from '../ui/input';
import { Button } from '../ui/button';
import { TooltipProvider } from '../ui/tooltip';
import { Collection, CollectionImage, CollectionItem } from '../components/Collection';
import { ContentTable } from '../components/ContentTable';
import { LibraryGrid } from './Audiobooks';
import type { ViewStylesType } from '../../configuration/constants/ViewStyle';

export default function Search() {
  const [view, setView] = useState<ViewStylesType>('grid');
  const sorting = usePageSort(searchSorts);
  const [params, setParams] = useSearchParams();
  const urlQuery = params.get('query') ?? '';
  const [query, changeQuery] = useState(urlQuery);
  const written = useRef<string | null>(null);
  // A delayed router update must never replace a newer edit. Follow external navigation instead.
  useEffect(() => {
    if (written.current !== urlQuery) changeQuery(urlQuery);
    written.current = null;
  }, [urlQuery]);

  useEffect(() => {
    if (query === urlQuery) return;
    const timeout = setTimeout(() => {
      const next = new URLSearchParams(params);
      if (query) next.set('query', query);
      else next.delete('query');
      next.delete('page');
      written.current = query;
      setParams(next, { replace: true });
    }, 300);
    return () => clearTimeout(timeout);
  }, [query, urlQuery, params, setParams]);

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
    if (sorting.by === 'relevance') return items;
    return [...items].sort(
      (a, b) => title(a).localeCompare(title(b)) * (sorting.order === 'asc' ? 1 : -1),
    );
  }
  const refresh = () => setRevision(value => value + 1);
  return (
    <div className="space-y-4">
      <title>YouTube Archivar | Search</title>
      <VideoQueryRedirect />
      <SearchControls
        query={query}
        changeQuery={changeQuery}
        refresh={refresh}
        sort={<SortControl {...sorting} />}
        view={view}
        onView={setView}
      />
      {query.trim() && !current && <p role="status">Searching…</p>}
      {current?.error && (
        <p role="alert" className="text-foreground">
          {current.error}
        </p>
      )}
      {data && (
        <>
          {data.queryType === 'audiobook' && (
            <AudiobookResults
              view={view}
              key={query}
              books={sorted(data.results.audiobook_results ?? [], item => item.title)}
            />
          )}
          {['simple', 'video'].includes(data.queryType) && (
            <section className="space-y-2">
              <h2 className="text-lg font-semibold">Video results</h2>
              <VideoCollection
                view={view}
                videos={sorted(data.results.video_results, item => item.title)}
                refresh={refresh}
              />
            </section>
          )}
          {['simple', 'channel'].includes(data.queryType) && (
            <section className="space-y-2">
              <h2 className="text-lg font-semibold">Channel results</h2>
              {!data.results.channel_results.length && <p>No channels found.</p>}
              <ChannelsList
                view={view}
                channels={sorted(data.results.channel_results, item => item.channel_name)}
                refresh={refresh}
              />
            </section>
          )}
          {['simple', 'playlist'].includes(data.queryType) && (
            <section className="space-y-2">
              <h2 className="text-lg font-semibold">Playlist results</h2>
              {!data.results.playlist_results.length && <p>No playlists found.</p>}
              <PlaylistList
                view={view}
                playlists={sorted(data.results.playlist_results, item => item.playlist_name)}
                refresh={refresh}
              />
            </section>
          )}
          {['simple', 'full'].includes(data.queryType) && (
            <section className="space-y-2">
              <h2 className="text-lg font-semibold">Subtitle results</h2>
              {!data.results.fulltext_results.length && <p>No subtitle matches found.</p>}
              <SubtitleResults
                view={view}
                items={sorted(data.results.fulltext_results, item => item.title)}
              />
            </section>
          )}
        </>
      )}
    </div>
  );
}

export function SearchControls({
  query,
  changeQuery,
  refresh,
  sort,
  view,
  onView,
}: {
  view: ViewStylesType;
  onView: (value: ViewStylesType) => void;
  sort: ReactNode;
  query: string;
  changeQuery: (value: string) => void;
  refresh: () => void;
}) {
  const input = useRef<HTMLInputElement>(null);
  return (
    <>
      <ContentHeading title="Search">
        <SearchExamples
          onExample={value => {
            changeQuery(value);
            input.current?.focus({ preventScroll: true });
          }}
        />
      </ContentHeading>
      <div className="space-y-2">
        <form
          onSubmit={event => {
            event.preventDefault();
            refresh();
          }}
          className="flex gap-2"
        >
          <Input
            ref={input}
            aria-label="Search archive"
            type="search"
            autoComplete="off"
            value={query}
            onChange={event => changeQuery(event.target.value)}
            placeholder="Search titles, channels, playlists or subtitles"
          />
          <Button variant="default" type="submit">
            <SearchIcon aria-hidden="true" />
            Search
          </Button>
        </form>
        <div className="flex flex-wrap items-center gap-2">
          <SearchFilterBar query={query} changeQuery={changeQuery} />
          <div className="ml-auto flex flex-wrap items-center justify-end gap-2">
            {sort}
            <TooltipProvider>
              <ViewSwitcher value={view} onChange={onView} />
            </TooltipProvider>
          </div>
        </div>
      </div>
    </>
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
      <h2 className="text-lg font-semibold">Audiobook results</h2>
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
      <Link to={NewRoutes.Channel(item.subtitle_channel_id)}>{item.subtitle_channel}</Link>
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
            <Link
              className="inline-flex items-center justify-center size-10 rounded-full focus-visible:ring-2"
              to={href}
              title="Play excerpt"
              aria-label={'Play excerpt from ' + item.title + ' at ' + item.subtitle_start}
            >
              <PlayOverlay compact />
            </Link>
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
