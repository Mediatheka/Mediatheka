import { RotateCcw, FilterX, Users, Undo2 } from 'lucide-react';
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import type { VideoType } from '../pages/Home';
import loadVideoListByFilter from '../api/loader/loadVideoListByPage';
import loadVideoById from '../api/loader/loadVideoById';
import updateWatchedState from '../api/actions/updateWatchedState';
import updateVideoProgressById from '../api/actions/updateVideoProgressById';
import updateUserConfig from '../api/actions/updateUserConfig';
import { useUserConfigStore } from '../stores/UserConfigStore';
import { Collection } from './components/Collection';
import VideoCard from './components/VideoCard';
import { VideoCollection, VideoCollectionSkeleton } from './components/VideoCollection';
import VideoQueryRedirect from './components/VideoQueryRedirect';
import { Button } from './ui/button';
import CollectionToolbar from './components/CollectionToolbar';
import CollectionFooter from './components/CollectionFooter';
import { usePagedList } from './lib/usePagedList';
import { errorMessage, assertResponse } from './videoMetadata';
import { Alert, AlertTitle } from './ui/alert';
import NewRoutes from './routes';

async function loadVideos(filter: Parameters<typeof loadVideoListByFilter>[0]) {
  const response = await loadVideoListByFilter(filter);
  assertResponse(response);
  const data = response.data;
  if (Array.isArray(data)) return { items: data as VideoType[] };
  if (!Array.isArray(data?.data)) throw new Error('Invalid video list response');
  return { items: data.data, pagination: data.paginate };
}

type HiddenVideo = {
  video: VideoType;
  source: 'library' | 'continue';
  trigger: Element | null;
};

export function Home() {
  const { userConfig, setUserConfig } = useUserConfigStore();
  const [searchParams, setSearchParams] = useSearchParams();
  const [refreshCount, setRefreshCount] = useState(0);
  const [continueResult, setContinueResult] = useState<{
    revision: number;
    videos: VideoType[];
    error?: string;
  }>();
  const [hiddenVideo, setHiddenVideo] = useState<HiddenVideo>();
  const [restoredTitle, setRestoredTitle] = useState('');
  const [undoing, setUndoing] = useState(false);
  const [undoError, setUndoError] = useState('');
  const undoButton = useRef<HTMLButtonElement>(null);
  const watchStatus = useRef<HTMLParagraphElement>(null);
  const [resetting, setResetting] = useState(false);
  const [resetError, setResetError] = useState('');
  const libraryHeading = useRef<HTMLHeadingElement>(null);
  const filtersActive = userConfig.hide_watched != null || userConfig.vid_type_filter != null;
  const library = usePagedList<VideoType>({
    query: JSON.stringify([
      userConfig.hide_watched,
      userConfig.vid_type_filter,
      userConfig.sort_by,
      userConfig.sort_order,
    ]),
    revision: String(refreshCount),
    failure: 'Could not load library videos',
    load: page =>
      loadVideos({
        page,
        watch:
          userConfig.hide_watched == null
            ? null
            : userConfig.hide_watched
              ? 'watched'
              : 'unwatched',
        type: userConfig.vid_type_filter ?? undefined,
        sort: userConfig.sort_by,
        order: userConfig.sort_order,
      }),
  });
  // A filtered zero alone cannot tell whether there are any videos in the library.
  const checkLibrary =
    filtersActive && !library.loading && !library.error && !library.items.length && !library.total;
  const unfiltered = usePagedList<VideoType>({
    query: 'unfiltered-library',
    revision: String(refreshCount),
    enabled: checkLibrary,
    load: () => loadVideos({ page: 1 }),
    failure: 'Could not check the library',
  });
  const continueError = continueResult?.revision === refreshCount ? continueResult.error : '';
  const [continueRetry, setContinueRetry] = useState(0);
  const refresh = useCallback(() => setRefreshCount(count => count + 1), []);

  useEffect(() => {
    let active = true;
    void loadVideos({ watch: 'continue' })
      .then(({ items }) => {
        if (active) setContinueResult({ revision: refreshCount, videos: items });
      })
      .catch(caught => {
        if (active)
          setContinueResult(previous => ({
            revision: refreshCount,
            videos: previous?.videos ?? [],
            error: errorMessage(caught, 'Could not load Continue Watching'),
          }));
      });
    return () => {
      active = false;
    };
  }, [refreshCount, continueRetry]);

  const refreshVideo = async (video: VideoType, source: HiddenVideo['source']) => {
    const activeElement = document.activeElement;
    const trigger = activeElement?.closest('li, [data-slot="card"]') ? activeElement : null;
    const hideWatched = () => useUserConfigStore.getState().userConfig.hide_watched === false;
    if (!video.player.watched && hideWatched()) {
      try {
        // Verify the watch state before offering Undo for a hidden video.
        const response = await loadVideoById(video.youtube_id);
        assertResponse(response);
        if (response.data?.player?.watched && hideWatched()) {
          setHiddenVideo({ video, source, trigger });
          setRestoredTitle('');
          setUndoError('');
        }
      } catch {
        // The list refresh still reconciles the card if the individual lookup fails.
      }
    }
    refresh();
  };

  const continuingVideos = continueResult?.videos ?? [];
  const canUndo =
    hiddenVideo &&
    (undoing ||
      Boolean(undoError) ||
      !(hiddenVideo.source === 'library' ? library.items : continuingVideos).some(
        video => video.youtube_id === hiddenVideo.video.youtube_id,
      ));

  useLayoutEffect(() => {
    if (
      canUndo &&
      hiddenVideo?.trigger &&
      !hiddenVideo.trigger.isConnected &&
      document.activeElement === document.body
    )
      undoButton.current?.focus();
  }, [canUndo, hiddenVideo]);

  const undo = async () => {
    if (!hiddenVideo || undoing) return;
    const { video } = hiddenVideo;
    setUndoing(true);
    setUndoError('');
    try {
      assertResponse(await updateWatchedState({ id: video.youtube_id, is_watched: false }));
      if (video.player.position > 5)
        assertResponse(
          await updateVideoProgressById({
            youtubeId: video.youtube_id,
            currentProgress: video.player.position,
          }),
        );
      if (document.activeElement === undoButton.current) watchStatus.current?.focus();
      setHiddenVideo(current => (current === hiddenVideo ? undefined : current));
      setRestoredTitle(video.title);
    } catch {
      setUndoError('Could not undo the watched change. Try Undo again.');
    } finally {
      setUndoing(false);
      refresh();
    }
  };

  const resetFilters = async () => {
    if (resetting) return;
    setResetting(true);
    setResetError('');
    try {
      const { hide_watched, vid_type_filter } = useUserConfigStore.getState().userConfig;
      const response = await updateUserConfig({ hide_watched: null, vid_type_filter: null });
      assertResponse(response);
      if (!response.data) throw new Error('Configuration response missing');
      const latest = useUserConfigStore.getState().userConfig;
      setUserConfig({
        ...latest,
        hide_watched:
          latest.hide_watched === hide_watched ? response.data.hide_watched : latest.hide_watched,
        vid_type_filter:
          latest.vid_type_filter === vid_type_filter
            ? response.data.vid_type_filter
            : latest.vid_type_filter,
      });
      if (searchParams.has('page'))
        setSearchParams(previous => {
          const next = new URLSearchParams(previous);
          next.delete('page');
          return next;
        });
      libraryHeading.current?.focus();
    } catch {
      setResetError('Could not reset filters. Try Reset again.');
    } finally {
      setResetting(false);
    }
  };

  const empty = library.error ? null : library.total ? (
    <p>No videos on this page.</p>
  ) : checkLibrary && unfiltered.error ? (
    <div className="flex flex-wrap items-center gap-3">
      <p role="alert">{unfiltered.error}</p>
      <Button variant="default" onClick={unfiltered.retry}>
        <RotateCcw aria-hidden="true" />
        Retry
      </Button>
    </div>
  ) : checkLibrary && unfiltered.items.length ? (
    <div className="space-y-2">
      <div className="flex flex-wrap items-center gap-3">
        <p>No videos match these filters.</p>
        <Button
          variant="secondary"
          aria-label="Reset filters"
          disabled={resetting}
          onClick={() => void resetFilters()}
        >
          <FilterX aria-hidden="true" />
          Reset
        </Button>
      </div>
      {resetError && <p role="alert">{resetError}</p>}
    </div>
  ) : (
    <div className="flex flex-wrap items-center gap-3">
      <p>Your library is empty.</p>
      <Button variant="secondary" asChild>
        <Link to={NewRoutes.Channels}>
          <Users aria-hidden="true" />
          Browse channels
        </Link>
      </Button>
    </div>
  );

  return (
    <div className="space-y-4">
      <title>YouTube Archivar | Home</title>
      <h1 className="sr-only">Home</h1>
      <VideoQueryRedirect />
      {library.invalidPage && <p role="alert">Invalid page. Showing the first page.</p>}
      <div className={canUndo || restoredTitle ? 'space-y-2' : 'sr-only'}>
        <p ref={watchStatus} role="status" aria-live="polite" tabIndex={-1}>
          {canUndo ? (
            <>
              {`${hiddenVideo.video.title} was marked watched and hidden.`}
              <span className="sr-only"> Undo is available.</span>
            </>
          ) : restoredTitle ? (
            `${restoredTitle} was marked unwatched.`
          ) : (
            ''
          )}
        </p>
        {canUndo && (
          <Button
            ref={undoButton}
            variant="secondary"
            aria-disabled={undoing}
            onClick={() => void undo()}
          >
            <Undo2 aria-hidden="true" />
            Undo
          </Button>
        )}
        {undoError && <p role="alert">{undoError}</p>}
      </div>
      {!continueResult && library.loading && !library.items.length && (
        <VideoCollectionSkeleton view="grid" count={2} label="Loading Continue Watching…" />
      )}
      {continueError && (
        <div className="flex items-center gap-3">
          <Alert variant="destructive">
            <AlertTitle>{continueError}</AlertTitle>
          </Alert>
          <Button variant="default" onClick={() => setContinueRetry(count => count + 1)}>
            <RotateCcw aria-hidden="true" />
            Retry
          </Button>
        </div>
      )}
      {continuingVideos.length > 0 && (
        <section aria-labelledby="continue-watching-heading" className="space-y-3">
          <h2 id="continue-watching-heading" className="text-xl font-semibold">
            Continue Watching
          </h2>
          {/* Always cards: the Library view setting does not apply here. */}
          <Collection grid>
            {continuingVideos.map(video => (
              <VideoCard
                key={video.youtube_id}
                video={video}
                refresh={() => void refreshVideo(video, 'continue')}
              />
            ))}
          </Collection>
        </section>
      )}
      <section aria-labelledby="library-heading" className="space-y-4">
        <h2
          ref={libraryHeading}
          id="library-heading"
          tabIndex={-1}
          className="text-xl font-semibold"
        >
          Library
        </h2>
        <div inert={resetting}>
          <CollectionToolbar watched="hide_watched" type sort view="view_style_home" />
        </div>
        <VideoCollection
          key={JSON.stringify([userConfig.hide_watched, userConfig.vid_type_filter])}
          videos={library.items}
          refresh={refresh}
          onVideoRefresh={video => void refreshVideo(video, 'library')}
          loading={library.loading || (checkLibrary && unfiltered.loading)}
          bulk={false}
          sort={{ by: userConfig.sort_by, order: userConfig.sort_order }}
          empty={empty}
        />
        <CollectionFooter list={library} noun="videos" />
      </section>
    </div>
  );
}
