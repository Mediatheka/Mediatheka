import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { AlertCircle, Check, Circle } from 'lucide-react';
import { Link, useLocation, useSearchParams } from 'react-router-dom';
import loadVideoById, { type VideoResponseType } from '../../api/loader/loadVideoById';
import loadPlaylistById from '../../api/loader/loadPlaylistById';
import updateWatchedState from '../../api/actions/updateWatchedState';
import { useAppSettingsStore } from '../../stores/AppSettingsStore';
import Routes from '../routes';
import VideoPlayer from './VideoPlayer';
import GoogleCast from './GoogleCast';
import { Button } from '../ui/button';
import { Card, CardContent } from '../ui/card';
import { Alert, AlertDescription } from '../ui/alert';
import { assertResponse } from '../videoMetadata';

type Props = { videoId: string | null };
type InlinePlayerOpener = { id: string; videoId: string; compact: boolean };
type WatchUpdate = { videoId: string; watched: boolean };

function restoreThumbnailFocus(opener: InlinePlayerOpener | undefined) {
  const thumbnails = Array.from(document.querySelectorAll<HTMLElement>('[data-inline-video]'));
  const matches = thumbnails.filter(thumbnail => thumbnail.dataset.inlineVideo === opener?.videoId);
  const thumbnail =
    (opener && document.getElementById(opener.id)) ||
    matches.find(match => Boolean(match.dataset.compact) === opener?.compact) ||
    matches[0] ||
    thumbnails.find(link => link.tabIndex === 0);
  if (thumbnail) {
    thumbnail.focus();
    return;
  }
  const main = document.querySelector<HTMLElement>('main');
  if (main) {
    if (!main.hasAttribute('tabindex')) {
      main.tabIndex = -1;
      main.addEventListener('blur', () => main.removeAttribute('tabindex'), { once: true });
    }
    main.focus();
  }
}

export default function EmbeddableVideoPlayer({ videoId }: Props) {
  const [, setQuery] = useSearchParams();
  const { state } = useLocation();
  const opener = (state as { inlinePlayerOpener?: InlinePlayerOpener } | null)?.inlinePlayerOpener;
  const previous = useRef<{ videoId: string; opener?: InlinePlayerOpener }>(null);
  const player = useRef<HTMLDivElement>(null);
  const { appSettingsConfig } = useAppSettingsStore();
  const [video, setVideo] = useState<VideoResponseType>();
  const [playlists, setPlaylists] = useState<{ id: string; name: string }[]>([]);
  const [error, setError] = useState('');
  const [watchFailure, setWatchFailure] = useState<WatchUpdate>();
  const [pending, setPending] = useState(false);
  const [revision, setRevision] = useState(0);
  const refresh = () => setRevision(value => value + 1);
  useLayoutEffect(() => {
    if (videoId) {
      if (previous.current?.videoId !== videoId || (opener && opener !== previous.current.opener)) {
        previous.current = { videoId, opener };
        player.current?.focus({ preventScroll: true });
        player.current?.scrollIntoView({ block: 'start' });
      }
    } else if (previous.current) {
      const { opener } = previous.current;
      previous.current = null;
      restoreThumbnailFocus(opener);
    }
  }, [opener, videoId]);

  const changeWatched = async (update: WatchUpdate) => {
    if (pending) return;
    setPending(true);
    try {
      assertResponse(await updateWatchedState({ id: update.videoId, is_watched: update.watched }));
      setWatchFailure(undefined);
      refresh();
    } catch {
      setWatchFailure(update);
    } finally {
      setPending(false);
    }
  };
  useEffect(() => {
    if (!videoId) return;
    let active = true;
    const load = async () => {
      await Promise.resolve();
      if (!active) return;
      setError('');
      setPlaylists([]);
      try {
        const response = await loadVideoById(videoId);
        if (response.error || response.status < 200 || response.status >= 300 || !response.data)
          throw new Error('Video unavailable.');
        if (!active) return;
        setVideo(response.data);
        const results = await Promise.all(
          (response.data.playlist ?? []).map(id => loadPlaylistById(id)),
        );
        if (results.some(result => result.error || result.status < 200 || result.status >= 300))
          throw new Error('Playlist context unavailable.');
        if (active)
          setPlaylists(
            results.flatMap(result =>
              result.data?.playlist_subscribed
                ? [{ id: result.data.playlist_id, name: result.data.playlist_name }]
                : [],
            ),
          );
      } catch (error) {
        if (active) setError(error instanceof Error ? error.message : 'Video unavailable.');
      }
    };
    void load();
    return () => {
      active = false;
    };
  }, [videoId, revision]);
  if (!videoId) return null;
  const current = video?.youtube_id === videoId ? video : undefined;
  return (
    <Card
      ref={player}
      role="region"
      aria-label="Inline video player"
      tabIndex={-1}
      className="mb-6 scroll-mt-4 focus-visible:ring-[3px] focus-visible:ring-ring/50"
    >
      <CardContent className="space-y-4 p-4">
        <div className="flex justify-end">
          <Button
            variant="outline"
            onClick={() =>
              setQuery(params => {
                const next = new URLSearchParams(params);
                next.delete('videoId');
                return next;
              })
            }
          >
            Close player
          </Button>
        </div>
        {error && (
          <div role="alert">
            <p>{error}</p>
            <Button variant="default" onClick={refresh}>
              Retry
            </Button>
          </div>
        )}
        {!current && !error && <p role="status">Loading video…</p>}
        {current && (
          <>
            <VideoPlayer video={current} embed autoplay onWatchStateChanged={refresh} />
            <div className="flex flex-wrap items-center gap-3">
              <Button
                variant={current.player.watched ? 'default' : 'outline'}
                aria-pressed={current.player.watched}
                aria-disabled={pending}
                className="aria-disabled:opacity-50"
                onClick={() =>
                  void changeWatched({
                    videoId: current.youtube_id,
                    watched: !current.player.watched,
                  })
                }
              >
                {current.player.watched ? (
                  <Check aria-hidden="true" />
                ) : (
                  <Circle aria-hidden="true" />
                )}
                <span>Watched</span>
              </Button>
              {appSettingsConfig.application.enable_cast && (
                <GoogleCast video={current} setRefresh={refresh} onWatchStateChanged={refresh} />
              )}
            </div>
            {pending && (
              <p role="status" className="sr-only">
                Saving…
              </p>
            )}
            {watchFailure?.videoId === current.youtube_id && (
              <div className="space-y-2">
                <Alert variant="destructive">
                  <AlertCircle aria-hidden="true" />
                  <AlertDescription>
                    {watchFailure.watched
                      ? 'Could not mark the video as watched. Try again.'
                      : 'Could not mark the video as unwatched. Try again.'}
                  </AlertDescription>
                </Alert>
                <Button
                  variant="outline"
                  aria-disabled={pending}
                  onClick={() => void changeWatched(watchFailure)}
                >
                  Retry
                </Button>
              </div>
            )}
            <Link
              className="block font-medium hover:underline"
              to={Routes.Channel(current.channel.channel_id)}
            >
              {current.channel.channel_name}
            </Link>
            {playlists.map(item => (
              <Link
                key={item.id}
                className="block text-sm hover:underline"
                to={Routes.Playlist(item.id)}
              >
                {item.name}
              </Link>
            ))}
            <h2 className="text-xl font-semibold">
              <Link className="hover:underline" to={Routes.Video(current.youtube_id)}>
                {current.title}
              </Link>
            </h2>
          </>
        )}
      </CardContent>
    </Card>
  );
}
