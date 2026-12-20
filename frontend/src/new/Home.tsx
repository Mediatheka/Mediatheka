import { useCollection } from './lib/useCollection';
import { videoSorts } from './lib/pageSort';
import { ContentHeading } from './components/ContentHeading';
import { RotateCcw, FilterX, Users, Undo2 } from 'lucide-react';
import { useCallback, useLayoutEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import type { VideoType } from '../pages/Home';
import loadVideoById from '../api/loader/loadVideoById';
import updateWatchedState from '../api/actions/updateWatchedState';
import updateVideoProgressById from '../api/actions/updateVideoProgressById';
import updateUserConfig from '../api/actions/updateUserConfig';
import { useUserConfigStore } from '../stores/UserConfigStore';
import { VideoCollection } from './components/VideoCollection';
import VideoQueryRedirect from './components/VideoQueryRedirect';
import { Button } from './ui/button';
import CollectionToolbar from './components/CollectionToolbar';
import CollectionFooter from './components/CollectionFooter';
import { usePagedList } from './lib/usePagedList';
import { loadVideos } from './lib/videoList';
import { assertResponse } from './videoMetadata';
import NewRoutes from './routes';

type HiddenVideo = {
  video: VideoType;
  trigger: Element | null;
};

export function Home() {
  const { setUserConfig } = useUserConfigStore();
  const [refreshCount, setRefreshCount] = useState(0);
  const [hiddenVideo, setHiddenVideo] = useState<HiddenVideo>();
  const [restoredTitle, setRestoredTitle] = useState('');
  const [undoing, setUndoing] = useState(false);
  const [undoError, setUndoError] = useState('');
  const undoButton = useRef<HTMLButtonElement>(null);
  const watchStatus = useRef<HTMLParagraphElement>(null);
  const [resetting, setResetting] = useState(false);
  const [resetError, setResetError] = useState('');
  const libraryHeading = useRef<HTMLHeadingElement>(null);
  const collection = useCollection(videoSorts, {
    kind: 'videos',
    viewKey: 'view_style_home',
    watched: 'hide_watched',
    sources: true,
    videoSort: true,
  });
  const { videoType, status, terms, by, order, source } = collection.state;
  const filtersActive = !!(videoType || status || terms || source);
  const library = usePagedList<VideoType>({
    full: true,
    query: collection.key,
    revision: String(refreshCount),
    failure: 'Could not load library videos',
    load: page =>
      source === 'none' || status === 'none'
        ? Promise.resolve({ items: [] })
        : loadVideos({
            page,
            status,
            type: videoType,
            channelTypesOnly: true,
            q: terms,
            sort: by,
            order,
            source,
          }),
  });
  // A filtered zero alone cannot tell whether there are any videos in the library.
  const checkLibrary =
    filtersActive && !library.loading && !library.error && !library.items.length && !library.total;
  const unfiltered = usePagedList<VideoType>({
    full: true,
    query: 'unfiltered-library',
    revision: String(refreshCount),
    enabled: checkLibrary,
    load: () => loadVideos({ page: 1 }),
    failure: 'Could not check the library',
  });
  const refresh = useCallback(() => setRefreshCount(count => count + 1), []);

  const refreshVideo = async (video: VideoType) => {
    const activeElement = document.activeElement;
    const trigger = activeElement?.closest('li, [data-slot="card"]') ? activeElement : null;
    const hideWatched = () => !!status && status !== 'finished';
    if (!video.player.watched && hideWatched()) {
      try {
        // Verify the watch state before offering Undo for a hidden video.
        const response = await loadVideoById(video.youtube_id);
        assertResponse(response);
        if (response.data?.player?.watched && hideWatched()) {
          setHiddenVideo({ video, trigger });
          setRestoredTitle('');
          setUndoError('');
        }
      } catch {
        // The list refresh still reconciles the card if the individual lookup fails.
      }
    }
    refresh();
  };

  const canUndo =
    hiddenVideo &&
    (undoing ||
      Boolean(undoError) ||
      !library.items.some(video => video.youtube_id === hiddenVideo.video.youtube_id));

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
      const { hide_watched, vid_type_filter, sort_by, sort_order } =
        useUserConfigStore.getState().userConfig;
      const response = await updateUserConfig({
        hide_watched: null,
        vid_type_filter: null,
        sort_by: 'published',
        sort_order: 'desc',
      });
      assertResponse(response);
      if (!response.data) throw new Error('Configuration response missing');
      const latest = useUserConfigStore.getState().userConfig;
      setUserConfig({
        ...latest,
        sort_by: latest.sort_by === sort_by ? response.data.sort_by : latest.sort_by,
        sort_order: latest.sort_order === sort_order ? response.data.sort_order : latest.sort_order,
        hide_watched:
          latest.hide_watched === hide_watched ? response.data.hide_watched : latest.hide_watched,
        vid_type_filter:
          latest.vid_type_filter === vid_type_filter
            ? response.data.vid_type_filter
            : latest.vid_type_filter,
      });
      collection.reset();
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
          aria-label="Reset Filters"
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
      <p>Your video library is empty.</p>
      <Button variant="secondary" asChild>
        <Link to={NewRoutes.Channels}>
          <Users aria-hidden="true" />
          Browse Channels
        </Link>
      </Button>
    </div>
  );

  return (
    <div className="space-y-4">
      <title>Mediatheka | Video Library</title>
      <ContentHeading title="Video Library" count={library.total} />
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
      <section aria-labelledby="library-heading" className="space-y-4">
        <h2
          ref={libraryHeading}
          id="library-heading"
          tabIndex={-1}
          className="sr-only focus:not-sr-only"
        >
          Library
        </h2>
        <VideoCollection
          toolbar={
            <div inert={resetting}>
              <CollectionToolbar collection={collection} />
            </div>
          }
          view={collection.view}
          videos={library.items}
          refresh={refresh}
          onVideoRefresh={video => void refreshVideo(video)}
          loading={library.loading || (checkLibrary && unfiltered.loading)}
          sort={{ by, order }}
          empty={empty}
        />
        <CollectionFooter list={library} noun={['video', 'videos']} />
      </section>
    </div>
  );
}
