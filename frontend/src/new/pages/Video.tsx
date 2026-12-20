import { hasAppHistory } from '../lib/navigation';
import { ArrowLeft, CirclePause, CirclePlay, RotateCcw } from 'lucide-react';
import { Collection } from '../components/Collection';
import VideoCard from '../components/VideoCard';
import { useEffect, useState } from 'react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import loadVideoById, { type VideoResponseType } from '../../api/loader/loadVideoById';
import loadVideoNav, { type VideoNavResponseType } from '../../api/loader/loadVideoNav';
import loadSimilarVideosById from '../../api/loader/loadSimilarVideosById';
import getApiUrl from '../../configuration/getApiUrl';
import type { ApiResponseType } from '../../functions/APIClient';
import { useUserConfigStore } from '../../stores/UserConfigStore';
import Routes from '../routes';
import VideoPlayer from '../components/VideoPlayer';
import VideoDetails from '../components/VideoDetails';
import { Button } from '../ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '../ui/card';
import { playerMediaUrl } from '../lib/player';

function dataOrThrow<T>(response: ApiResponseType<T>): T | undefined {
  if (response.error || response.status < 200 || response.status >= 300)
    throw new Error(response.error?.error ?? `Request failed (${response.status}).`);
  return response.data;
}

export default function Video() {
  const { videoId } = useParams<{ videoId: string }>();
  const navigate = useNavigate();
  const { autoplay, theater_mode, playback_speed } = useUserConfigStore(state => state.userConfig);
  const [query] = useSearchParams();
  const [video, setVideo] = useState<VideoResponseType>();
  const [nav, setNav] = useState<VideoNavResponseType[]>([]);
  const [similar, setSimilar] = useState<VideoResponseType[]>([]);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [revision, setRevision] = useState(0);
  const [seek, setSeek] = useState<number>();
  const [autoplayPlaylist, setAutoplayPlaylist] = useState(() =>
    localStorage.getItem('playlistAutoplay') === 'true'
      ? (localStorage.getItem('playlistIdForAutoplay') ?? '')
      : '',
  );
  const refresh = () => setRevision(value => value + 1);

  useEffect(() => {
    if (!videoId) return;
    let active = true;
    setVideo(previous => (previous?.youtube_id === videoId ? previous : undefined));
    setNav([]);
    setSimilar([]);
    setErrors({});
    setSeek(undefined);
    const load = async <T,>(
      key: string,
      loader: () => Promise<ApiResponseType<T>>,
      setter: (data: T) => void,
    ) => {
      try {
        const value = dataOrThrow(await loader());
        if (value === undefined) throw new Error('Empty response.');
        if (active) setter(value);
      } catch (error) {
        if (active)
          setErrors(previous => ({
            ...previous,
            [key]: error instanceof Error ? error.message : 'Request failed. Retry.',
          }));
      }
    };
    void load('video', () => loadVideoById(videoId), setVideo);
    void load('playlist navigation', () => loadVideoNav(videoId), setNav);
    void load('similar videos', () => loadSimilarVideosById(videoId), setSimilar);
    return () => {
      active = false;
    };
  }, [videoId, revision]);

  useEffect(() => {
    localStorage.setItem('playlistAutoplay', String(Boolean(autoplayPlaylist)));
    localStorage.setItem('playlistIdForAutoplay', autoplayPlaylist);
  }, [autoplayPlaylist]);

  const current = video?.youtube_id === videoId ? video : undefined;
  const tab =
    current?.kind === 'film'
      ? Routes.Films
      : current?.kind === 'episode'
        ? Routes.Series
        : Routes.Videos;
  return (
    <div className="mx-auto w-full max-w-7xl space-y-4 sm:space-y-6 sm:p-4 md:p-6">
      <Button
        variant="secondary"
        disabled={!current && !errors.video && !hasAppHistory()}
        onClick={() => (hasAppHistory() ? navigate(-1) : navigate(tab, { replace: true }))}
      >
        <ArrowLeft aria-hidden="true" />
        Back
      </Button>
      {Object.entries(errors).map(([key, error]) => (
        <div key={key} role="alert" className="rounded-lg border border-destructive p-4">
          <p>
            Could not load {key}: {error}
          </p>
          <Button variant="default" onClick={refresh}>
            <RotateCcw aria-hidden="true" />
            Retry
          </Button>
        </div>
      ))}
      {!current && !errors.video && <p role="status">Loading video…</p>}
      {current && (
        <>
          <title>{`Mediatheka | ${current.title}`}</title>
          <VideoPlayer
            video={current}
            seekToTimestamp={seek}
            setSeekToTimestamp={setSeek}
            autoplay={autoplay || Boolean(autoplayPlaylist)}
            defaultTheater={theater_mode}
            defaultSpeed={playback_speed}
            timestamp={query.get('t')}
            onCastPause={refresh}
            onWatchStateChanged={refresh}
            onVideoEnd={() => {
              const next = nav.find(item => item.playlist_meta.playlist_id === autoplayPlaylist)
                ?.playlist_next?.youtube_id;
              if (next && !errors['playlist navigation']) navigate(Routes.Video(next));
            }}
          />
          {autoplayPlaylist && errors['playlist navigation'] && (
            <p role="alert">
              Autoplay is unavailable because playlist navigation failed. Retry loading above or
              turn off autoplay.
            </p>
          )}
          <VideoDetails
            key={`details-${current.youtube_id}`}
            video={current}
            onSeek={setSeek}
            onRefresh={refresh}
          />
          {nav.map(item => (
            <Card key={item.playlist_meta.playlist_id}>
              <CardHeader>
                <CardTitle>
                  <Link
                    className="hover:underline"
                    to={Routes.Playlist(item.playlist_meta.playlist_id)}
                  >
                    Playlist [{(item.playlist_meta.current_idx + 1).toLocaleString()}]:{' '}
                    {item.playlist_meta.playlist_name}
                  </Link>
                </CardTitle>
              </CardHeader>
              <CardContent className="space-y-4">
                <Button
                  variant="default"
                  aria-pressed={autoplayPlaylist === item.playlist_meta.playlist_id}
                  onClick={() =>
                    setAutoplayPlaylist(value =>
                      value === item.playlist_meta.playlist_id
                        ? ''
                        : item.playlist_meta.playlist_id,
                    )
                  }
                >
                  {autoplayPlaylist === item.playlist_meta.playlist_id ? (
                    <CirclePause aria-hidden="true" />
                  ) : (
                    <CirclePlay aria-hidden="true" />
                  )}
                  {autoplayPlaylist === item.playlist_meta.playlist_id
                    ? 'Turn off autoplay'
                    : 'Turn on autoplay'}
                </Button>
                <div className="grid gap-4 sm:grid-cols-2">
                  {(['playlist_previous', 'playlist_next'] as const).map(key => {
                    const entry = item[key];
                    return entry ? (
                      <Link
                        key={key}
                        className="flex min-w-0 items-center gap-3 rounded-lg border p-3 hover:bg-accent"
                        to={Routes.Video(entry.youtube_id)}
                      >
                        <img
                          className="aspect-video w-28 rounded object-cover"
                          src={playerMediaUrl(entry.vid_thumb, getApiUrl())}
                          alt=""
                        />
                        <div>
                          <p className="text-sm text-muted-foreground">
                            {key === 'playlist_previous' ? 'Previous' : 'Next'}
                          </p>
                          <p className="font-medium">
                            [{(entry.idx + 1).toLocaleString()}] {entry.title}
                          </p>
                        </div>
                      </Link>
                    ) : (
                      <div key={key} />
                    );
                  })}
                </div>
              </CardContent>
            </Card>
          ))}
          {autoplayPlaylist && (
            <Button variant="secondary" onClick={() => setAutoplayPlaylist('')}>
              <CirclePause aria-hidden="true" />
              Turn off playlist autoplay
            </Button>
          )}
          {similar.length > 0 && (
            <section className="space-y-3" aria-labelledby="similar-heading">
              <h2 id="similar-heading" className="text-xl font-semibold">
                Similar videos
              </h2>
              <Collection grid horizontalOnMobile>
                {similar.map(item => (
                  <VideoCard key={item.youtube_id} video={item} refresh={refresh} />
                ))}
              </Collection>
            </section>
          )}
        </>
      )}
    </div>
  );
}
