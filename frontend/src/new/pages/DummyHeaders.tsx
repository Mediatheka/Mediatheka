import type { ViewStylesType } from '../../configuration/constants/ViewStyle';
import { usePageSort, searchSorts } from '../lib/pageSort';
import { ContentHeading } from '../components/ContentHeading';
import { useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { Link, useLoaderData } from 'react-router-dom';
import { ArrowLeft } from 'lucide-react';
import loadPlaylistList from '../../api/loader/loadPlaylistList';
import loadSearch from '../../api/loader/loadSearch';
import { useUserConfigStore } from '../../stores/UserConfigStore';
import CollectionToolbar, { SortControl } from '../components/CollectionToolbar';
import { collectionGrid } from '../components/collectionLayout';
import { VideoCollection } from '../components/VideoCollection';
import { loadVideos } from '../lib/videoList';
import { assertResponse } from '../videoMetadata';
import Audiobooks from './Audiobooks';
import Channel from './Channel';
import Channels from './Channels';
import Playlist from './Playlist';
import Playlists from './Playlists';
import { SearchControls } from './Search';
import { Start } from './Start';

const noop = () => {};
const query = 'video: active:yes';
async function samples() {
  const config = useUserConfigStore.getState().userConfig;
  const [videos, playlists, search] = await Promise.all([
    loadVideos({
      page: 1,
      sort: config.sort_by,
      order: config.sort_order,
      type: config.vid_type_filter ?? undefined,
      watch: config.hide_watched == null ? null : config.hide_watched ? 'watched' : 'unwatched',
    }),
    loadPlaylistList({ page: 1 }),
    loadSearch(encodeURIComponent(query)),
  ]);
  assertResponse(playlists);
  assertResponse(search);
  const channelSource =
    videos.items.find(v => v.vid_type === 'videos') ??
    (await loadVideos({ page: 1, type: 'videos' })).items[0];
  const lists = playlists.data?.data ?? [];
  const playlist = lists.find(p => p.playlist_entries?.some(e => e.downloaded)) ?? lists[0];
  return {
    videos: videos.items,
    videoCount: videos.pagination?.total_hits,
    channelId: channelSource?.channel.channel_id,
    playlistId: playlist?.playlist_id,
    results: search.data?.results.video_results ?? [],
  };
}

// eslint-disable-next-line react-refresh/only-export-components
export const loader = samples;

// Let reviewers inspect the sort options without saving account preferences.
const previewControls = '[data-collection-search], select[aria-label="Sort by"]';
function previewRoot(root: HTMLDivElement | null) {
  if (!root) return;
  const restrict = (parent: Element) => {
    for (const child of parent.children) {
      if (!(child instanceof HTMLElement) || child.matches(previewControls)) continue;
      const containsControl = !!child.querySelector(previewControls);
      child.inert = !containsControl;
      if (containsControl) restrict(child);
    }
  };
  const observer = new MutationObserver(() => restrict(root));
  observer.observe(root, { childList: true, subtree: true });
  restrict(root);
  return () => observer.disconnect();
}

function Example({ name, children }: { name: string; children: ReactNode }) {
  return (
    <section className="space-y-4 border-t pt-5" aria-label={name}>
      {['Home', 'Channel', 'Playlist'].includes(name) && (
        <h2 className="text-sm font-medium text-muted-foreground">{name}</h2>
      )}
      <div
        ref={previewRoot}
        onChangeCapture={event => {
          if (event.target instanceof HTMLSelectElement) event.stopPropagation();
        }}
      >
        {children}
      </div>
    </section>
  );
}

export function Component() {
  const sorting = usePageSort(searchSorts);
  const [view, setView] = useState<ViewStylesType>('grid');
  const { videos, videoCount, channelId, playlistId, results } = useLoaderData<typeof samples>();
  const probe = useRef<HTMLDivElement>(null);
  const [limit, setLimit] = useState(1);
  useLayoutEffect(() => {
    // Measure the actual grid templates so the previews follow the app's breakpoints.
    const grid = probe.current!;
    const columns = (element: HTMLElement) =>
      getComputedStyle(element).gridTemplateColumns.split(' ').length;
    const measure = () => {
      setLimit(columns(grid));
    };
    const observer = new ResizeObserver(measure);
    observer.observe(grid);
    window.addEventListener('resize', measure);
    measure();
    return () => {
      observer.disconnect();
      window.removeEventListener('resize', measure);
    };
  }, []);
  return (
    <div className="space-y-9 pb-10">
      <title>Content page headers | YouTube Archivar</title>
      <header className="space-y-2">
        <Link
          to="/dummy/"
          className="inline-flex items-center gap-2 text-sm text-primary hover:underline"
        >
          <ArrowLeft className="size-4" aria-hidden="true" />
          Library components
        </Link>
        <h1 className="text-2xl font-semibold">Content page headers</h1>
        <p className="text-sm text-muted-foreground">
          Try the search buttons or open a sort menu to inspect its options. Sorting is read-only
          here.
        </p>
        <div aria-hidden="true">
          <div ref={probe} className={collectionGrid} />
        </div>
      </header>
      <Example name="Videos">
        <section className="space-y-4">
          <ContentHeading title="Videos" count={videoCount} />
          <CollectionToolbar watched="hide_watched" type sort view="view_style_home" previewGrid />
          <VideoCollection
            videos={videos.slice(0, limit)}
            refresh={noop}
            bulk={false}
            view="grid"
          />
        </section>
      </Example>
      <Example name="Audiobooks">
        <Audiobooks preview={{ limit }} />
      </Example>
      <Example name="Channels">
        <Channels preview={{ limit }} />
      </Example>
      <Example name="Playlists">
        <Playlists preview={{ limit }} />
      </Example>
      {channelId && (
        <Example name="Channel">
          <Channel preview={{ id: channelId, limit }} />
        </Example>
      )}
      {playlistId && (
        <Example name="Playlist">
          <Playlist preview={{ id: playlistId, limit }} />
        </Example>
      )}
      <Example name="Search">
        <div className="space-y-4">
          <SearchControls
            query={query}
            changeQuery={noop}
            refresh={noop}
            view={view}
            onView={setView}
            sort={<SortControl {...sorting} />}
          />
          <section className="space-y-2">
            <h2 className="text-lg font-semibold">Video results</h2>
            <VideoCollection videos={results.slice(0, limit)} refresh={noop} view={view} />
          </section>
        </div>
      </Example>
      <Example name="Home">
        <Start introOnly />
      </Example>
    </div>
  );
}
