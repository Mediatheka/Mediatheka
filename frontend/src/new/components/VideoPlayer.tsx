import { type ReactNode, useCallback, useEffect, useRef, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import type { VideoResponseType } from '../../api/loader/loadVideoById';
import updateVideoProgressById from '../../api/actions/updateVideoProgressById';
import loadVideoSponsorBlock, {
  type SponsorBlockType,
} from '../../api/loader/loadVideoSponsorBlock';
import getApiUrl from '../../configuration/getApiUrl';
import formatTime from '../../functions/formatTime';
import {
  Captions,
  Maximize,
  Minimize,
  Pause,
  PictureInPicture2,
  Play,
  RotateCcw,
  RectangleHorizontal,
  Volume2,
  VolumeX,
} from 'lucide-react';
import { Button } from '../ui/button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
} from '../ui/dropdown-menu';
import { Slider } from '../ui/slider';
import { cn } from '../lib/utils';
import {
  PLAYER_SPEED_MAX,
  PLAYER_SPEED_MIN,
  PLAYER_SPEED_STEP,
  playerSpeed,
  playerSpeedLabel,
  playerSpeedStep,
  playerEditable,
  playerMediaUrl,
  playerPosition,
  playerTimestamp,
  playerProgressDue,
  playerProgressQueue,
  playerSponsorSegment,
} from '../lib/player';

type VideoPlayerProps = {
  video: VideoResponseType;
  autoplay?: boolean;
  onWatchStateChanged?: (status: boolean) => void;
  onVideoEnd?: () => void;
  seekToTimestamp?: number;
  setSeekToTimestamp?: (timestamp: number | undefined) => void;
  // Floats at the top right of the video and fades with the controls, e.g. the Cast button.
  overlay?: ReactNode;
};

export default function VideoPlayer(props: VideoPlayerProps) {
  // Reset media-owned state only when video changes, not when metadata refreshes.
  return <Player key={props.video.youtube_id} {...props} />;
}

function Player({
  video,
  autoplay = false,
  onWatchStateChanged,
  onVideoEnd,
  seekToTimestamp,
  setSeekToTimestamp,
  overlay,
}: VideoPlayerProps) {
  const media = useRef<HTMLVideoElement>(null);
  const container = useRef<HTMLDivElement>(null);
  const [query] = useSearchParams();
  const timestamp = query.get('t');
  const initialPosition = useRef(playerTimestamp(timestamp, playerPosition(video.player.position)));
  const previousTimestamp = useRef(timestamp);
  const callbacks = useRef({ onWatchStateChanged, onVideoEnd, watched: video.player.watched });
  const [speed, setSpeed] = useState(() => {
    return playerSpeed(localStorage.getItem('playerSpeed') ?? 1);
  });
  const speedRef = useRef(speed);
  // The speed n returns to after switching to normal speed.
  const dialedSpeed = useRef(speed === 1 ? 1 : speed);
  const [theater, setTheater] = useState(false);
  const [help, setHelp] = useState(false);
  const [error, setError] = useState('');
  const [progressError, setProgressError] = useState('');
  const [sponsorBlock, setSponsorBlock] = useState<SponsorBlockType>();
  const [skipped, setSkipped] = useState<{ from: number; to: number }>();
  const [subtitle, setSubtitle] = useState(-1);
  // Mirrors of the media element for the custom controls.
  const [playing, setPlaying] = useState(false);
  const [time, setTime] = useState(0);
  const [duration, setDuration] = useState(0);
  const [volume, setVolume] = useState(1);
  const [muted, setMuted] = useState(false);
  const [fullscreenOn, setFullscreenOn] = useState(false);
  // Controls stay visible while paused, while a menu is open and for a moment after the pointer or focus moves.
  const [active, setActive] = useState(true);
  const [menuOpen, setMenuOpen] = useState(false);
  const [focusInside, setFocusInside] = useState(false);
  const hideTimer = useRef<number | undefined>(undefined);
  const lastSubtitle = useRef(0);
  const lastBucket = useRef(-1);
  const endedHandled = useRef(false);
  const alive = useRef(true);
  const base = getApiUrl();
  const src = playerMediaUrl(video.media_url, base);
  const poster = playerMediaUrl(video.vid_thumb_url, base);

  useEffect(() => {
    const controller = new AbortController();
    const timeout = window.setTimeout(() => controller.abort(), 5000);
    void loadVideoSponsorBlock(video.youtube_id, controller.signal)
      .then(result => {
        if (!controller.signal.aborted) setSponsorBlock(result);
      })
      .catch(() => {
        // Playback is independent of the lookup.
      })
      .finally(() => window.clearTimeout(timeout));
    return () => {
      controller.abort();
      window.clearTimeout(timeout);
    };
  }, [video.youtube_id]);

  useEffect(() => {
    callbacks.current = { onWatchStateChanged, onVideoEnd, watched: video.player.watched };
  }, [onWatchStateChanged, onVideoEnd, video.player.watched]);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  const queueProgress = useRef<ReturnType<typeof playerProgressQueue> | null>(null);
  useEffect(() => {
    queueProgress.current = playerProgressQueue(
      async position => {
        const response = await updateVideoProgressById({
          youtubeId: video.youtube_id,
          currentProgress: position,
        });
        if (response.status < 200 || response.status >= 300 || response.error)
          throw new Error('Progress could not be saved.');
        if (alive.current && response.data?.watched && !callbacks.current.watched) {
          callbacks.current.watched = true;
          callbacks.current.onWatchStateChanged?.(true);
        }
      },
      () => alive.current,
    );
    return () => {
      queueProgress.current = null;
    };
  }, [video.youtube_id]);

  const save = useCallback(async (position: number) => {
    try {
      await queueProgress.current?.(position);
      if (!alive.current) return;
      setProgressError('');
      if (media.current?.ended && !endedHandled.current) {
        endedHandled.current = true;
        callbacks.current.onVideoEnd?.();
      }
    } catch {
      if (alive.current) setProgressError('Progress could not be saved. Retry before leaving.');
    }
  }, []);

  const play = useCallback(async () => {
    try {
      await media.current?.play();
      setError('');
    } catch {
      setError(
        'Playback did not start. Select Play to retry; the browser may have blocked autoplay, or the media may be unavailable.',
      );
    }
  }, []);

  const fullscreen = useCallback(async () => {
    try {
      if (document.fullscreenElement) await document.exitFullscreen();
      else await container.current?.requestFullscreen();
    } catch {
      setError('Fullscreen is unavailable. Try the fullscreen control of the native player.');
    }
  }, []);

  const pictureInPicture = useCallback(async () => {
    try {
      if (document.pictureInPictureElement) await document.exitPictureInPicture();
      else await media.current?.requestPictureInPicture();
    } catch {
      setError('Picture-in-picture unavailable for this video.');
    }
  }, []);

  const togglePlay = useCallback(() => {
    if (media.current?.paused) void play();
    else media.current?.pause();
  }, [play]);

  const reveal = useCallback(() => {
    setActive(true);
    window.clearTimeout(hideTimer.current);
    hideTimer.current = window.setTimeout(() => setActive(false), 2500);
  }, []);
  useEffect(() => () => window.clearTimeout(hideTimer.current), []);

  // Speed extensions often swallow the media element's ratechange event, so its handler never runs:
  // read the actual rate as well, so the speed control follows them.
  useEffect(() => {
    const timer = window.setInterval(() => {
      const element = media.current;
      // Before metadata the element still reports its default 1×, not the saved speed.
      if (!element || element.readyState < 1) return;
      const rate = element.playbackRate;
      if (rate !== 1) dialedSpeed.current = rate;
      if (rate === speedRef.current) return;
      speedRef.current = rate;
      localStorage.setItem('playerSpeed', String(rate));
      setSpeed(rate);
    }, 500);
    return () => window.clearInterval(timer);
  }, []);

  useEffect(() => {
    const changed = () => setFullscreenOn(document.fullscreenElement === container.current);
    document.addEventListener('fullscreenchange', changed);
    return () => document.removeEventListener('fullscreenchange', changed);
  }, []);

  const selectSubtitle = useCallback((index: number) => {
    const tracks = media.current?.textTracks;
    if (!tracks) return;
    Array.from(tracks).forEach((track, i) => {
      track.mode = i === index ? 'showing' : 'disabled';
    });
    if (index >= 0) lastSubtitle.current = index;
    setSubtitle(index);
  }, []);

  useEffect(() => {
    const tracks = media.current?.textTracks;
    if (!tracks) return;
    const changed = () => {
      const index = Array.from(tracks).findIndex(track => track.mode === 'showing');
      setSubtitle(index);
      if (index >= 0) lastSubtitle.current = index;
    };
    tracks.addEventListener('change', changed);
    return () => tracks.removeEventListener('change', changed);
  }, []);

  useEffect(() => {
    const element = media.current;
    if (!element) return;
    const seek = () => {
      const queryPosition =
        previousTimestamp.current !== timestamp ? playerTimestamp(timestamp, NaN) : undefined;
      const requestedSeek =
        seekToTimestamp ?? (Number.isFinite(queryPosition) ? queryPosition : undefined);
      if (requestedSeek === undefined || !Number.isFinite(element.duration)) return;
      if (
        !Number.isFinite(requestedSeek) ||
        requestedSeek < 0 ||
        requestedSeek > element.duration
      ) {
        setError('Timestamp outside video duration. Choose another timestamp.');
        setSeekToTimestamp?.(undefined);
        previousTimestamp.current = timestamp;
        return;
      }
      element.currentTime = requestedSeek;
      setSeekToTimestamp?.(undefined);
      previousTimestamp.current = timestamp;
      void play();
      container.current?.scrollIntoView({ block: 'start' });
    };
    seek();
    element.addEventListener('loadedmetadata', seek);
    return () => element.removeEventListener('loadedmetadata', seek);
  }, [timestamp, seekToTimestamp, setSeekToTimestamp, play]);

  useEffect(() => {
    const element = media.current;
    if (!element) return;
    const keyboard = (event: KeyboardEvent) => {
      if (
        event.defaultPrevented ||
        event.ctrlKey ||
        event.altKey ||
        event.metaKey ||
        playerEditable(event.target)
      )
        return;
      const changeSpeed = (value: number) => {
        element.playbackRate = value;
      };
      switch (event.key) {
        case ' ':
          if (element.paused) void play();
          else element.pause();
          break;
        case 'p':
          if (document.pictureInPictureEnabled) void pictureInPicture();
          break;
        case 'm':
          element.muted = !element.muted;
          break;
        case 'f':
          void fullscreen();
          break;
        case 't':
          setTheater(value => !value);
          break;
        case 'Escape':
          setTheater(false);
          setHelp(false);
          break;
        case '?':
          setHelp(value => !value);
          break;
        case 'c':
          selectSubtitle(
            Array.from(element.textTracks).some(track => track.mode === 'showing')
              ? -1
              : lastSubtitle.current,
          );
          break;
        case 'h':
        case 'ArrowLeft':
          element.currentTime = Math.max(0, element.currentTime - 5);
          break;
        case 'l':
        case 'ArrowRight':
          element.currentTime = Math.min(element.duration || Infinity, element.currentTime + 5);
          break;
        case 'j':
        case 'ArrowDown':
          changeSpeed(playerSpeedStep(element.playbackRate, -1));
          break;
        case 'k':
        case 'ArrowUp':
          changeSpeed(playerSpeedStep(element.playbackRate, 1));
          break;
        case 'n':
          if (element.playbackRate !== 1) {
            dialedSpeed.current = element.playbackRate;
            changeSpeed(1);
          } else changeSpeed(dialedSpeed.current);
          break;
        default:
          return;
      }
      event.preventDefault();
    };
    window.addEventListener('keydown', keyboard);
    return () => window.removeEventListener('keydown', keyboard);
  }, [fullscreen, pictureInPicture, play, selectSubtitle]);

  useEffect(() => {
    if (!('mediaSession' in navigator)) return;
    const session = navigator.mediaSession;
    // Media Session is mutable browser state, not React-owned data.
    // eslint-disable-next-line react-hooks/immutability
    session.metadata = new MediaMetadata({
      title: video.title,
      artist: video.channel.channel_name,
      artwork: poster ? [{ src: poster }] : [],
    });
    const actions: [MediaSessionAction, MediaSessionActionHandler][] = [
      [
        'play',
        () => {
          void play();
        },
      ],
      ['pause', () => media.current?.pause()],
      [
        'seekbackward',
        details => {
          if (media.current)
            media.current.currentTime = Math.max(
              0,
              media.current.currentTime - (details.seekOffset ?? 5),
            );
        },
      ],
      [
        'seekforward',
        details => {
          if (media.current)
            media.current.currentTime = Math.min(
              media.current.duration,
              media.current.currentTime + (details.seekOffset ?? 5),
            );
        },
      ],
      [
        'seekto',
        details => {
          if (media.current && details.seekTime !== undefined)
            media.current.currentTime = Math.min(
              media.current.duration,
              playerPosition(details.seekTime),
            );
        },
      ],
    ];
    const registered: MediaSessionAction[] = [];
    actions.forEach(([action, handler]) => {
      try {
        session.setActionHandler(action, handler);
        registered.push(action);
      } catch {
        /* Browser may support only some actions. */
      }
    });
    return () => {
      registered.forEach(action => session.setActionHandler(action, null));
      session.metadata = null;
      session.playbackState = 'none';
    };
  }, [video.title, video.channel.channel_name, poster, play]);

  const controlsShown = !playing || active || menuOpen || help || focusInside;
  // Menus render into the fullscreen element while it is fullscreen; elsewhere they are hidden behind it.
  const portal = fullscreenOn ? (document.fullscreenElement as HTMLElement | null) : undefined;
  const subtitleTracks = (video.subtitles ?? []).filter(track =>
    playerMediaUrl(track.media_url, base),
  );

  if (!src) return <p role="alert">Invalid video media URL.</p>;
  return (
    <section className="space-y-3" aria-label="Video player">
      <div
        ref={container}
        className={
          // Theater only widens the player to the full viewport width; it stays in the page flow.
          theater
            ? 'relative left-1/2 w-screen -translate-x-1/2 overflow-hidden bg-black'
            : 'overflow-hidden rounded-xl border bg-black'
        }
      >
        <div
          className={cn(
            'relative bg-black',
            fullscreenOn && 'flex h-full items-center',
            !controlsShown && 'cursor-none',
          )}
          onPointerMove={reveal}
          onPointerDown={reveal}
          onPointerLeave={() => setActive(false)}
          onFocusCapture={reveal}
          onFocus={event => setFocusInside((event.target as Node) !== media.current)}
          onBlur={event => {
            if (!event.currentTarget.contains(event.relatedTarget)) setFocusInside(false);
          }}
        >
          <video
            ref={media}
            aria-label={video.title}
            className={
              fullscreenOn
                ? 'h-full w-full'
                : theater
                  ? 'max-h-[85dvh] w-full'
                  : 'max-h-[75dvh] w-full'
            }
            src={src}
            poster={poster}
            playsInline
            crossOrigin="use-credentials"
            onLoadedMetadata={event => {
              const element = event.currentTarget;
              element.volume = Math.min(
                1,
                playerPosition(localStorage.getItem('playerVolume') ?? 1, 1),
              );
              element.playbackRate = speed;
              element.currentTime = Math.min(element.duration || Infinity, initialPosition.current);
              setDuration(element.duration);
              setVolume(element.volume);
              setMuted(element.muted);
              if (autoplay) void play();
            }}
            onClick={togglePlay}
            onDoubleClick={() => void fullscreen()}
            onDurationChange={event => setDuration(event.currentTarget.duration)}
            onVolumeChange={event => {
              setVolume(event.currentTarget.volume);
              setMuted(event.currentTarget.muted);
              localStorage.setItem('playerVolume', String(event.currentTarget.volume));
            }}
            onRateChange={event => {
              if (event.currentTarget.playbackRate !== 1)
                dialedSpeed.current = event.currentTarget.playbackRate;
              speedRef.current = event.currentTarget.playbackRate;
              setSpeed(event.currentTarget.playbackRate);
              localStorage.setItem('playerSpeed', String(event.currentTarget.playbackRate));
            }}
            onTimeUpdate={event => {
              const element = event.currentTarget;
              const time = element.currentTime;
              setTime(time);
              const segment = playerSponsorSegment(time, sponsorBlock);
              if (segment) {
                element.currentTime = Math.min(element.duration, segment.segment[1]);
                setSkipped({ from: segment.segment[0], to: segment.segment[1] });
              } else if (skipped && time > skipped.to + 10) setSkipped(undefined);
              if (playerProgressDue(time, element.duration, lastBucket.current)) {
                lastBucket.current = Math.floor(time / 10);
                void save(time);
              }
              if (
                'mediaSession' in navigator &&
                Number.isFinite(element.duration) &&
                element.duration > 0
              ) {
                try {
                  navigator.mediaSession.setPositionState({
                    duration: element.duration,
                    playbackRate: element.playbackRate,
                    position: Math.min(element.duration, time),
                  });
                } catch {
                  /* Partial Media Session implementations omit position state. */
                }
              }
            }}
            onPlay={() => {
              setPlaying(true);
              reveal();
              endedHandled.current = false;
              if ('mediaSession' in navigator) navigator.mediaSession.playbackState = 'playing';
            }}
            onPause={event => {
              setPlaying(false);
              if ('mediaSession' in navigator) navigator.mediaSession.playbackState = 'paused';
              const element = event.currentTarget;
              if (element.currentTime >= 10 && element.currentTime <= element.duration * 0.95)
                void save(element.currentTime);
            }}
            onEnded={async event => {
              setSkipped(undefined);
              await save(event.currentTarget.currentTime);
            }}
            onError={() =>
              setError('The video could not be loaded. Check the connection and retry.')
            }
          >
            {video.subtitles?.map((track, index) => {
              const url = playerMediaUrl(track.media_url, base);
              return url ? (
                <track
                  key={`${track.lang}-${index}`}
                  kind="subtitles"
                  src={url}
                  srcLang={track.lang}
                  label={`${track.name}${track.source === 'auto' ? ' - auto' : ''}`}
                />
              ) : null;
            })}
          </video>
          {help && (
            <p className="absolute top-3 right-3 rounded-md bg-black/70 px-2 py-1 text-sm text-white">
              Keyboard shortcuts · press ? to hide
              <span className="sr-only">
                : Space play or pause, m mute, c subtitles, p picture-in-picture, t theater, f
                fullscreen, h or Left back 5 seconds, l or Right forward 5 seconds, j or Down
                slower, k or Up faster, n switch between normal and chosen speed.
              </span>
            </p>
          )}
          {overlay && (
            <div
              className={cn(
                'absolute top-3 right-3 transition-opacity',
                controlsShown ? 'opacity-100' : 'pointer-events-none opacity-0',
              )}
            >
              {overlay}
            </div>
          )}
          {skipped && (
            <p
              role="status"
              className="absolute top-3 left-3 rounded-md bg-black/70 px-2 py-1 text-sm text-white"
            >
              Skipped sponsor segment {formatTime(skipped.from)}–{formatTime(skipped.to)}
            </p>
          )}
          <div
            className={cn(
              'absolute inset-x-0 bottom-0 space-y-1 bg-gradient-to-t from-black/80 via-black/40 to-transparent px-3 pt-12 pb-2 text-white transition-opacity',
              controlsShown ? 'opacity-100' : 'pointer-events-none opacity-0',
            )}
          >
            <Hint
              show={help}
              keys={[
                ['← h', 'left-of-center'],
                ['l →', 'right-of-center'],
              ]}
              className="flex"
              onTimeline
            >
              <Slider
                className="h-8 [&_[data-slot=slider-track]]:bg-white/30"
                min={0}
                max={duration || 1}
                step={0.1}
                value={[Math.min(time, duration || 0)]}
                onValueChange={([value]) => {
                  if (media.current) media.current.currentTime = value;
                  setTime(value);
                }}
                thumbLabel="Seek"
                thumbValueText={`${formatTime(time)} of ${formatTime(duration)}`}
              >
                {duration > 0 &&
                  sponsorBlock?.segments.map(({ segment: [from, to] }) => (
                    <span
                      key={`${from}-${to}`}
                      aria-hidden
                      className="pointer-events-none absolute top-1/2 h-1.5 -translate-y-1/2 bg-chart-2"
                      style={{
                        left: `${(from / duration) * 100}%`,
                        width: `${((to - from) / duration) * 100}%`,
                      }}
                    />
                  ))}
              </Slider>
            </Hint>
            <div className="flex items-center gap-1">
              <Hint show={help} keys="Space">
                <Button
                  variant="ghost"
                  size="icon"
                  className="text-white hover:bg-white/20 hover:text-white"
                  aria-label={playing ? 'Pause' : 'Play'}
                  aria-keyshortcuts="Space"
                  title={playing ? 'Pause (Space)' : 'Play (Space)'}
                  onClick={togglePlay}
                >
                  {playing ? <Pause /> : <Play />}
                </Button>
              </Hint>
              <Hint show={help} keys="m">
                <Button
                  variant="ghost"
                  size="icon"
                  className="text-white hover:bg-white/20 hover:text-white"
                  aria-label={muted ? 'Unmute' : 'Mute'}
                  aria-keyshortcuts="m"
                  title={muted ? 'Unmute (m)' : 'Mute (m)'}
                  onClick={() => {
                    if (media.current) media.current.muted = !media.current.muted;
                  }}
                >
                  {muted || volume === 0 ? <VolumeX /> : <Volume2 />}
                </Button>
              </Hint>
              <Slider
                className="hidden w-20 sm:flex [&_[data-slot=slider-track]]:bg-white/30"
                min={0}
                max={1}
                step={0.05}
                value={[muted ? 0 : volume]}
                onValueChange={([value]) => {
                  if (!media.current) return;
                  media.current.volume = value;
                  media.current.muted = value === 0;
                }}
                thumbLabel="Volume"
                thumbValueText={`${Math.round((muted ? 0 : volume) * 100)} %`}
              />
              <span className="ml-2 text-sm tabular-nums">
                {formatTime(time)} / {formatTime(duration)}
              </span>
              <span className="flex-1" />
              <span className="flex items-center gap-2 self-stretch">
                <span className="flex items-center gap-2 self-stretch">
                  <span
                    className="w-12 text-right text-sm tabular-nums"
                    aria-hidden
                    title="Playback speed (j / k, n: switch to normal speed and back)"
                  >
                    {playerSpeedLabel(speed)}
                  </span>
                  <Hint
                    show={help}
                    keys={[
                      ['↓ j', 'start'],
                      ['n', 'center'],
                      ['↑ k', 'end'],
                    ]}
                    className="inline-flex items-center self-stretch"
                  >
                    <Slider
                      className="w-16 sm:w-24 [&_[data-slot=slider-track]]:bg-white/30"
                      min={PLAYER_SPEED_MIN}
                      max={PLAYER_SPEED_MAX}
                      step={PLAYER_SPEED_STEP}
                      value={[Math.min(PLAYER_SPEED_MAX, Math.max(PLAYER_SPEED_MIN, speed))]}
                      onValueChange={([value]) => {
                        if (media.current) media.current.playbackRate = Math.round(value * 10) / 10;
                      }}
                      thumbLabel="Playback speed"
                      thumbValueText={playerSpeedLabel(speed)}
                    />
                  </Hint>
                </span>
              </span>
              {subtitleTracks.length > 0 && (
                <Hint show={help} keys="c">
                  <DropdownMenu onOpenChange={setMenuOpen}>
                    <DropdownMenuTrigger asChild>
                      <Button
                        variant="ghost"
                        size="icon"
                        className={cn(
                          'text-white hover:bg-white/20 hover:text-white',
                          subtitle >= 0 && 'text-primary hover:text-primary',
                        )}
                        aria-label="Subtitles"
                        aria-keyshortcuts="c"
                        title="Subtitles (c)"
                      >
                        <Captions />
                      </Button>
                    </DropdownMenuTrigger>
                    <DropdownMenuContent container={portal} align="end" side="top">
                      <DropdownMenuLabel>Subtitles</DropdownMenuLabel>
                      <DropdownMenuRadioGroup
                        value={String(subtitle)}
                        onValueChange={value => selectSubtitle(Number(value))}
                      >
                        <DropdownMenuRadioItem value="-1">Off</DropdownMenuRadioItem>
                        {subtitleTracks.map((track, index) => (
                          <DropdownMenuRadioItem
                            key={`${track.lang}-${index}`}
                            value={String(index)}
                          >
                            {track.name}
                            {track.source === 'auto' ? ' - auto' : ''}
                          </DropdownMenuRadioItem>
                        ))}
                      </DropdownMenuRadioGroup>
                    </DropdownMenuContent>
                  </DropdownMenu>
                </Hint>
              )}
              {'pictureInPictureEnabled' in document && document.pictureInPictureEnabled && (
                <Hint show={help} keys="p">
                  <Button
                    variant="ghost"
                    size="icon"
                    className="text-white hover:bg-white/20 hover:text-white"
                    aria-label="Picture-in-picture"
                    aria-keyshortcuts="p"
                    title="Picture-in-picture (p)"
                    onClick={() => void pictureInPicture()}
                  >
                    <PictureInPicture2 />
                  </Button>
                </Hint>
              )}
              {!fullscreenOn && (
                <Hint show={help} keys="t">
                  <Button
                    variant="ghost"
                    size="icon"
                    className={cn(
                      'text-white hover:bg-white/20 hover:text-white',
                      theater && 'text-primary hover:text-primary',
                    )}
                    aria-label={theater ? 'Exit theater' : 'Theater'}
                    aria-keyshortcuts="t"
                    aria-pressed={theater}
                    title={theater ? 'Exit theater (t)' : 'Theater (t)'}
                    onClick={() => setTheater(value => !value)}
                  >
                    <RectangleHorizontal />
                  </Button>
                </Hint>
              )}
              <Hint show={help} keys="f">
                <Button
                  variant="ghost"
                  size="icon"
                  className="text-white hover:bg-white/20 hover:text-white"
                  aria-label={fullscreenOn ? 'Exit fullscreen' : 'Fullscreen'}
                  aria-keyshortcuts="f"
                  title={fullscreenOn ? 'Exit fullscreen (f)' : 'Fullscreen (f)'}
                  onClick={() => void fullscreen()}
                >
                  {fullscreenOn ? <Minimize /> : <Maximize />}
                </Button>
              </Hint>
            </div>
          </div>
        </div>
      </div>
      {error && (
        <div role="alert" className="rounded-lg border border-destructive p-3">
          <p>{error}</p>
          <Button
            variant="default"
            onClick={() => {
              if (media.current?.error) media.current.load();
              void play();
            }}
          >
            <Play aria-hidden="true" />
            Play / Retry
          </Button>
        </div>
      )}
      {progressError && (
        <div role="alert" className="rounded-lg border border-destructive p-3">
          <p>{progressError}</p>
          <Button
            variant="default"
            onClick={async () => {
              await save(media.current?.currentTime ?? 0);
            }}
          >
            <RotateCcw aria-hidden="true" />
            Retry saving progress
          </Button>
        </div>
      )}
    </section>
  );
}

type Placement = 'start' | 'center' | 'end' | 'left-of-center' | 'right-of-center';

/**
 * Shows a control's keyboard shortcuts while the shortcut overlay is on. All labels sit in one row just above
 * the timeline, over their own control, so the controls never move.
 */
function Hint({
  show,
  keys,
  onTimeline = false,
  className,
  children,
}: {
  show: boolean;
  // A single key centred over the control, or keys placed at its start, centre and end.
  keys: string | [string, Placement][];
  // The timeline's labels sit directly above it; the button row's labels clear the timeline as well.
  onTimeline?: boolean;
  className?: string;
  children: ReactNode;
}) {
  const placed: [string, Placement][] = typeof keys === 'string' ? [[keys, 'center']] : keys;
  return (
    // Every wrapper in the button row stretches to the row's full height, so all labels measure from one edge.
    <span className={cn('relative', className ?? 'inline-flex items-center self-stretch')}>
      {children}
      {show &&
        placed.map(([key, at]) => (
          <kbd
            key={key}
            aria-hidden
            className={cn(
              'pointer-events-none absolute z-10 rounded-md bg-black/80 px-2 py-1 font-sans text-sm leading-none whitespace-nowrap text-white ring-1 ring-white/30',
              // The timeline is h-8 and sits space-y-1 above the 2.25rem button row.
              onTimeline ? 'bottom-[calc(100%+0.25rem)]' : 'bottom-[calc(100%+2.5rem)]',
              at === 'start' && 'left-0',
              at === 'center' && 'left-1/2 -translate-x-1/2',
              at === 'end' && 'right-0',
              at === 'left-of-center' && 'right-1/2 mr-1',
              at === 'right-of-center' && 'left-1/2 ml-1',
            )}
          >
            {key}
          </kbd>
        ))}
    </span>
  );
}
