import { PlaybackControl } from '../PlaybackControl';
import { type ReactNode, useCallback, useEffect, useRef, useState } from 'react';
import GoogleCast from './GoogleCast';
import { useCoarsePointer, useMobile } from '../../lib/buttonSize';
import styles from './VideoPlayer.module.css';
import type { VideoResponseType } from '../../../api/loader/loadVideoById';
import updateVideoProgressById from '../../../api/actions/updateVideoProgressById';
import loadVideoSponsorBlock, {
  type SponsorBlockType,
} from '../../../api/loader/loadVideoSponsorBlock';
import getApiUrl from '../../../configuration/getApiUrl';
import formatTime from '../../../functions/formatTime';
import {
  Captions,
  Gauge,
  Maximize,
  Minimize,
  PictureInPicture2,
  CircleAlert,
  RotateCcw,
  RotateCw,
  RectangleHorizontal,
  Volume2,
  VolumeX,
  X,
} from 'lucide-react';
import { Button } from '../../ui/button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
} from '../../ui/dropdown-menu';
import { Slider } from '../../ui/slider';
import { cn } from '../../lib/utils';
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
} from '../../lib/player';

type VideoPlayerProps = {
  video: VideoResponseType;
  autoplay?: boolean;
  defaultTheater?: boolean;
  defaultSpeed?: number;
  onWatchStateChanged?: (status: boolean) => void;
  onVideoEnd?: () => void;
  seekToTimestamp?: number;
  setSeekToTimestamp?: (timestamp: number | undefined) => void;
  timestamp?: string | null;
  onCastPause?: () => void;
};

export default function VideoPlayer(props: VideoPlayerProps) {
  // Reset media-owned state only when video changes, not when metadata refreshes.
  return <Player key={props.video.youtube_id} {...props} />;
}

function Player({
  video,
  autoplay = false,
  defaultTheater = false,
  defaultSpeed = 1,
  onWatchStateChanged,
  onVideoEnd,
  seekToTimestamp,
  setSeekToTimestamp,
  timestamp = null,
  onCastPause,
}: VideoPlayerProps) {
  const media = useRef<HTMLVideoElement>(null);
  const container = useRef<HTMLDivElement>(null);
  const initialPosition = useRef(playerTimestamp(timestamp, playerPosition(video.player.position)));
  const previousTimestamp = useRef(timestamp);
  const callbacks = useRef({ onWatchStateChanged, onVideoEnd, watched: video.player.watched });
  const [speed, setSpeed] = useState(() => playerSpeed(defaultSpeed));
  const speedRef = useRef(speed);
  // The speed n returns to after switching to normal speed.
  const dialedSpeed = useRef(speed === 1 ? 1 : speed);
  const [theater, setTheater] = useState(defaultTheater);
  const [help, setHelp] = useState(false);
  const [failure, setFailure] = useState('');
  const [notice, setNotice] = useState('');
  const [castError, setCastError] = useState('');
  const retryPosition = useRef<number | undefined>(undefined);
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
  const [deviceVolume, setDeviceVolume] = useState(false);
  const mobile = useMobile();
  const touch = useCoarsePointer();
  const largeControls = mobile || touch;
  const [adjustment, setAdjustment] = useState<'volume' | 'speed' | null>(null);
  const expandedRow = useRef<HTMLDivElement>(null);
  const volumeOpen = largeControls && adjustment === 'volume';
  const speedOpen = largeControls && adjustment === 'speed';
  useEffect(() => {
    if (!adjustment) return;
    const dismiss = (event: Event) => {
      if (event.target !== media.current && !expandedRow.current?.contains(event.target as Node))
        setAdjustment(null);
    };
    document.addEventListener('pointerdown', dismiss);
    document.addEventListener('focusin', dismiss);
    return () => {
      document.removeEventListener('pointerdown', dismiss);
      document.removeEventListener('focusin', dismiss);
    };
  }, [adjustment]);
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
      if (alive.current) setProgressError('Progress couldn’t be saved.');
    }
  }, []);

  const play = useCallback(async () => {
    const element = media.current;
    if (!element) return;
    if (element.error) {
      // Preserve the last playable position across a new media request.
      if (element.currentTime > 0) retryPosition.current = element.currentTime;
      else if (initialPosition.current >= video.player.duration) retryPosition.current = 0;
      element.load();
    }
    setFailure('');
    try {
      await element.play();
    } catch (reason) {
      const name = reason instanceof Error ? reason.name : undefined;
      if (!alive.current || name === 'AbortError') return;
      if (element.error) setFailure(mediaFailure(element.error.code));
      else if (name === 'NotAllowedError') setNotice(playPrompt);
      else setFailure('Playback couldn’t start. Try again.');
    }
  }, [video.player.duration]);

  const fullscreen = useCallback(async () => {
    try {
      const video = media.current as
        | (HTMLVideoElement & { webkitEnterFullscreen?: () => void })
        | null;
      if (document.fullscreenElement) await document.exitFullscreen();
      else if (!document.fullscreenEnabled && video?.webkitEnterFullscreen)
        video.webkitEnterFullscreen();
      else await container.current?.requestFullscreen();
    } catch {
      setNotice('Fullscreen is unavailable on this device.');
    }
  }, []);

  const pictureInPicture = useCallback(async () => {
    try {
      if (document.pictureInPictureElement) await document.exitPictureInPicture();
      else await media.current?.requestPictureInPicture();
    } catch {
      setNotice('Picture-in-picture is unavailable for this video.');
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
        setNotice('That timestamp is outside this video.');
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
          toggleMute(element);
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

  function skip(seconds: number) {
    const element = media.current;
    if (!element || !Number.isFinite(element.duration)) return;
    element.currentTime = Math.max(0, Math.min(element.duration, element.currentTime + seconds));
    setTime(element.currentTime);
    reveal();
  }

  const message = notice || castError || progressError;
  const controlsShown =
    !!failure || volumeOpen || speedOpen || !playing || active || menuOpen || help || focusInside;
  // Menus render into the fullscreen element while it is fullscreen; elsewhere they are hidden behind it.
  const portal = fullscreenOn ? (document.fullscreenElement as HTMLElement | null) : undefined;
  const subtitleTracks = (video.subtitles ?? []).filter(track =>
    playerMediaUrl(track.media_url, base),
  );

  const silent = muted || volume === 0;
  const volumeLabel = silent ? 'Muted' : `${Math.round(volume * 100)}%`;
  const muteButton = (
    <Button
      variant="ghost"
      size="icon"
      className="rounded-full text-white hover:bg-transparent hover:text-white hover:opacity-80"
      aria-label={silent ? 'Unmute' : 'Mute'}
      aria-keyshortcuts="m"
      title={silent ? 'Unmute (m)' : 'Mute (m)'}
      onClick={() => {
        if (media.current) toggleMute(media.current);
      }}
    >
      {silent ? <VolumeX /> : <Volume2 />}
    </Button>
  );
  const volumeSlider = (
    <Slider
      className={
        largeControls ? adjustmentSlider : 'mr-3 w-20 [&_[data-slot=slider-track]]:bg-white/30'
      }
      min={0}
      max={1}
      step={0.05}
      value={[muted ? 0 : volume]}
      onValueChange={([value]) => {
        const element = media.current;
        if (!element) return;
        // Keep the last audible level for unmuting.
        if (value === 0) {
          element.muted = true;
          return;
        }
        element.volume = value;
        if (largeControls && Math.abs(element.volume - value) > 0.01) {
          setDeviceVolume(true);
          return;
        }
        element.muted = false;
      }}
      thumbLabel="Volume"
      thumbValueText={volumeLabel}
    />
  );

  const speedButton = (
    <Button
      variant="secondary"
      aria-expanded={speedOpen}
      onClick={() => setAdjustment(speedOpen ? null : 'speed')}
      size="sm"
      className="rounded-full bg-transparent text-white tabular-nums hover:bg-transparent hover:text-white hover:opacity-80"
      aria-label={`Playback Speed, ${playerSpeedLabel(speed)}`}
      aria-keyshortcuts="j k n"
      title="Use j and k to adjust playback speed. Press n to toggle normal speed."
    >
      <Gauge aria-hidden="true" />
      <span className="min-w-[4ch]">{playerSpeedLabel(speed)}</span>
    </Button>
  );
  const speedSlider = (
    <Slider
      className={
        largeControls
          ? adjustmentSlider
          : 'w-28 self-stretch @3xl:w-36 [&_[data-slot=slider-track]]:bg-white/35'
      }
      min={PLAYER_SPEED_MIN}
      max={PLAYER_SPEED_MAX}
      step={PLAYER_SPEED_STEP}
      value={[Math.min(PLAYER_SPEED_MAX, Math.max(PLAYER_SPEED_MIN, speed))]}
      onValueChange={([value]) => {
        if (media.current) media.current.playbackRate = Math.round(value * 10) / 10;
      }}
      thumbLabel="Playback Speed"
      thumbValueText={playerSpeedLabel(speed)}
    />
  );

  if (!src)
    return (
      <section
        className={cn(styles.player, 'relative aspect-video overflow-hidden rounded-xl bg-black')}
        aria-label="Video Player"
      >
        <PlaybackFailure message="The video address is missing or invalid." />
      </section>
    );
  return (
    <section className={styles.player} aria-label="Video Player">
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
            '@container relative bg-black',
            fullscreenOn && 'flex h-full items-center',
            !controlsShown && 'cursor-none',
          )}
          onKeyDownCapture={event => {
            if (event.key === 'Escape' && adjustment) {
              event.preventDefault();
              setAdjustment(null);
            }
          }}
          onPointerMove={reveal}
          onPointerDown={reveal}
          onPointerLeave={event => {
            if (event.pointerType === 'mouse') setActive(false);
          }}
          onFocusCapture={reveal}
          onFocus={event => setFocusInside(event.target.matches(':focus-visible:not(video)'))}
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
              element.currentTime = Math.min(
                element.duration || Infinity,
                retryPosition.current ?? initialPosition.current,
              );
              retryPosition.current = undefined;
              setDuration(element.duration);
              setVolume(element.volume);
              setMuted(element.muted);
              // A browser may require a gesture. Leave manual playback available.
              if (autoplay) void element.play().catch(() => {});
            }}
            onClick={volumeOpen || speedOpen ? () => setAdjustment(null) : togglePlay}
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
            onPlaying={() => {
              setFailure('');
              setNotice(current => (current === playPrompt ? '' : current));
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
            onErrorCapture={event => {
              // Track load errors do not bubble. Catch them without interrupting video playback.
              const target = event.target as Element;
              if (target instanceof HTMLTrackElement) {
                if (target.track.mode === 'showing') {
                  selectSubtitle(-1);
                  setNotice('These subtitles couldn’t be loaded.');
                }
                return;
              }
              if (target !== event.currentTarget || !event.currentTarget.error) return;
              setPlaying(false);
              setFailure(mediaFailure(event.currentTarget.error.code));
            }}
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

          <div
            inert={!!failure}
            className={cn(
              styles.controls,
              'pointer-events-none absolute inset-0 flex flex-col justify-between bg-gradient-to-b from-black/50 via-black/15 to-black/65 p-2 text-white transition-opacity @lg:p-4 @3xl:p-6',
              controlsShown
                ? 'opacity-100 [&_button]:pointer-events-auto [&_[data-slot=slider]]:pointer-events-auto'
                : 'opacity-0',
            )}
          >
            <div
              inert={!!message}
              ref={volumeOpen ? expandedRow : undefined}
              className={cn(styles.row, message && 'invisible')}
              data-expanded={volumeOpen}
            >
              <div
                inert={volumeOpen}
                className={cn(styles.normal, 'flex items-center justify-between')}
              >
                <div className="flex items-center">
                  <Hint show={help} keys="f">
                    <Button
                      variant="ghost"
                      size="icon"
                      className="text-white hover:bg-transparent hover:text-white hover:opacity-80"
                      aria-label={fullscreenOn ? 'Exit Fullscreen' : 'Fullscreen'}
                      aria-keyshortcuts="f"
                      title={fullscreenOn ? 'Exit Fullscreen (f)' : 'Fullscreen (f)'}
                      onClick={() => void fullscreen()}
                    >
                      {fullscreenOn ? <Minimize /> : <Maximize />}
                    </Button>
                  </Hint>{' '}
                  {'pictureInPictureEnabled' in document && document.pictureInPictureEnabled && (
                    <Hint show={help} keys="p">
                      <Button
                        variant="ghost"
                        size="icon"
                        className="text-white hover:bg-transparent hover:text-white hover:opacity-80"
                        aria-label="Picture-in-Picture"
                        aria-keyshortcuts="p"
                        title="Picture-in-Picture (p)"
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
                        className="text-white hover:bg-transparent hover:text-white hover:opacity-80"
                        aria-label={theater ? 'Exit Theater' : 'Theater'}
                        aria-keyshortcuts="t"
                        aria-pressed={theater}
                        title={theater ? 'Exit Theater (t)' : 'Theater (t)'}
                        onClick={() => setTheater(value => !value)}
                      >
                        <RectangleHorizontal />
                      </Button>
                    </Hint>
                  )}
                </div>
                <div className="flex items-center">
                  <GoogleCast
                    video={video}
                    onCastPause={onCastPause}
                    setError={setCastError}
                    onWatchStateChanged={onWatchStateChanged}
                  />
                  {subtitleTracks.length > 0 && (
                    <Hint show={help} keys="c">
                      <DropdownMenu onOpenChange={setMenuOpen}>
                        <DropdownMenuTrigger asChild>
                          <Button
                            variant="ghost"
                            size="icon"
                            className="text-white hover:bg-transparent hover:text-white hover:opacity-80"
                            data-active={subtitle >= 0}
                            aria-label="Subtitles"
                            aria-keyshortcuts="c"
                            title="Subtitles (c)"
                          >
                            <Captions />
                          </Button>
                        </DropdownMenuTrigger>
                        <DropdownMenuContent
                          className={styles.player}
                          container={portal}
                          align="end"
                          side="bottom"
                        >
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
                </div>
              </div>
              {largeControls && (
                <div inert={!volumeOpen} className={cn(styles.adjustment, 'gap-2 pr-2')}>
                  {muteButton}
                  {deviceVolume ? (
                    <p role="status" className="flex-1 text-center text-xs">
                      Use your device’s volume buttons.
                    </p>
                  ) : (
                    <>
                      {volumeSlider}
                      <span className="min-w-[5ch] text-right text-xs font-medium tabular-nums">
                        {volumeLabel}
                      </span>
                    </>
                  )}
                </div>
              )}
              <div className={styles.trigger}>
                <Hint show={help} keys="m">
                  {largeControls ? (
                    <Button
                      variant="ghost"
                      size="icon"
                      className="text-white hover:bg-transparent hover:text-white hover:opacity-80"
                      aria-label={volumeOpen ? 'Close Volume' : `Volume, ${volumeLabel}`}
                      title={volumeOpen ? 'Close Volume' : 'Volume'}
                      aria-keyshortcuts="m"
                      aria-expanded={volumeOpen}
                      onClick={() => setAdjustment(volumeOpen ? null : 'volume')}
                    >
                      {volumeOpen ? <X /> : silent ? <VolumeX /> : <Volume2 />}
                    </Button>
                  ) : (
                    muteButton
                  )}
                </Hint>
                {!largeControls && volumeSlider}
              </div>
            </div>
            <div className="absolute top-1/2 left-1/2 flex -translate-1/2 items-center gap-5 @lg:gap-12 @3xl:gap-16">
              <SkipButton seconds={-10} seek={skip} />
              <Hint show={help} keys="Space" hintAbove>
                <PlaybackControl
                  playing={playing}
                  size="cover"
                  className={cn(
                    transport,
                    'before:-inset-1 @lg:before:-inset-4 [&_svg]:size-7 @lg:[&_svg]:size-9',
                  )}
                  aria-label={playing ? 'Pause' : 'Play'}
                  aria-keyshortcuts="Space"
                  title={playing ? 'Pause (Space)' : 'Play (Space)'}
                  onClick={togglePlay}
                />
              </Hint>

              <SkipButton seconds={10} seek={skip} />
            </div>
            <div
              ref={speedOpen ? expandedRow : undefined}
              className={styles.row}
              data-expanded={speedOpen}
            >
              <div inert={speedOpen} className={cn(styles.normal, 'flex items-center')}>
                <div className="flex min-w-0 flex-1 items-center gap-2 self-stretch px-1 text-xs font-medium tabular-nums drop-shadow @lg:gap-4 @lg:text-sm">
                  <span>{formatTime(time)}</span>
                  <Hint
                    show={help}
                    keys={[
                      ['← h', 'left-of-center'],
                      ['l →', 'right-of-center'],
                    ]}
                    className="flex min-w-0 flex-1 self-stretch"
                    hintAbove
                  >
                    <Slider
                      className="[&_[data-slot=slider-track]]:bg-white/35 [&_[data-slot=slider-thumb]]:border-white"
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
                            className="pointer-events-none absolute top-1/2 h-1.5 -translate-y-1/2 bg-neutral-500 ring-1 ring-black/60"
                            style={{
                              left: `${(from / duration) * 100}%`,
                              width: `${((to - from) / duration) * 100}%`,
                            }}
                          />
                        ))}
                    </Slider>
                  </Hint>

                  <span>−{formatTime(Math.max(0, duration - time))}</span>
                </div>
              </div>
              {largeControls && (
                <div inert={!speedOpen} className={cn(styles.adjustment, 'pl-4 pr-2')}>
                  {speedSlider}
                </div>
              )}
              <div className={styles.trigger}>
                <Hint show={help} keys="j n k" hintAbove>
                  {largeControls ? (
                    speedButton
                  ) : (
                    <span
                      className="flex items-center gap-3 self-stretch pl-4 @lg:pl-6"
                      title="Use j and k to adjust playback speed. Press n to toggle normal speed."
                    >
                      <Gauge aria-hidden="true" className="size-4" />
                      {speedSlider}
                      <span
                        aria-hidden="true"
                        className="min-w-[4ch] text-right text-sm font-medium tabular-nums"
                      >
                        {playerSpeedLabel(speed)}
                      </span>
                    </span>
                  )}
                </Hint>
              </div>
            </div>
          </div>
          {help && (
            <p className="pointer-events-none absolute inset-x-0 bottom-1/4 text-center text-sm text-white drop-shadow-md">
              Keyboard Shortcuts <span>Press ? to hide.</span>
              <span className="sr-only">
                Space play or pause, m mute, c subtitles, p picture-in-picture, t theater, f
                fullscreen, h or Left back 5 seconds, l or Right forward 5 seconds, j or Down
                slower, k or Up faster, n switch between normal and chosen speed.
              </span>
            </p>
          )}
          {skipped && (
            <p
              role="status"
              className="pointer-events-none absolute top-1/4 left-1/2 -translate-x-1/2 rounded-md bg-black/70 px-2 py-1 text-sm text-white"
            >
              Skipped sponsor segment {formatTime(skipped.from)}–{formatTime(skipped.to)}
            </p>
          )}
          {failure ? (
            <PlaybackFailure message={failure} retry={() => void play()} />
          ) : (
            message && (
              <div
                role="alert"
                className="absolute inset-x-2 top-2 z-10 mx-auto flex max-w-lg items-center gap-1 rounded-xl bg-black/90 pl-3 text-xs text-white @lg:text-sm"
              >
                <span className="flex-1">{message}</span>
                {!notice && !castError && progressError && (
                  <Button
                    variant="ghost"
                    size="icon"
                    className="text-white hover:bg-white/15 hover:text-white"
                    aria-label="Retry Saving Progress"
                    title="Retry Saving Progress"
                    onClick={() => void save(media.current?.currentTime ?? 0)}
                  >
                    <RotateCcw aria-hidden="true" />
                  </Button>
                )}
                <Button
                  variant="ghost"
                  size="icon"
                  className="text-white hover:bg-white/15 hover:text-white"
                  aria-label="Dismiss"
                  onClick={() => {
                    if (notice) setNotice('');
                    else if (castError) setCastError('');
                    else setProgressError('');
                  }}
                >
                  <X aria-hidden="true" />
                </Button>
              </div>
            )
          )}
        </div>
      </div>
    </section>
  );
}

const playPrompt = 'Tap Play to start the video.';

function mediaFailure(code: number) {
  switch (code) {
    case 1:
      return 'Loading was interrupted.';
    case 2:
      return 'Check your connection and try again.';
    case 3:
      return 'This device couldn’t decode the video.';
    case 4:
      return 'The file is unavailable or its format isn’t supported.';
    default:
      return 'The video couldn’t be loaded.';
  }
}

function PlaybackFailure({ message, retry }: { message: string; retry?: () => void }) {
  return (
    <div
      role="alert"
      className="absolute inset-0 z-10 flex flex-col items-center justify-center gap-3 overflow-auto bg-black px-4 text-center text-white"
    >
      <div className="space-y-1">
        <h2 className="flex items-center justify-center gap-2 font-semibold">
          <CircleAlert className="size-5" aria-hidden="true" />
          Video Unavailable
        </h2>
        <p className="text-sm text-neutral-300">{message}</p>
      </div>
      {retry && (
        <Button variant="default" size="sm" className="rounded-full" onClick={retry}>
          <RotateCcw aria-hidden="true" />
          Retry
        </Button>
      )}
    </div>
  );
}

function toggleMute(element: HTMLVideoElement) {
  if (element.volume === 0) {
    element.volume = 1;
    element.muted = false;
  } else element.muted = !element.muted;
}

const transport =
  'relative isolate rounded-full bg-transparent text-white hover:bg-transparent hover:text-white active:scale-95 before:absolute before:-z-10 before:rounded-full hover:opacity-80';

const adjustmentSlider =
  'flex-1 self-stretch [&_[data-slot=slider-track]]:bg-white/35 [&_[data-slot=slider-thumb]]:border-white';

function SkipButton({ seconds, seek }: { seconds: number; seek: (seconds: number) => void }) {
  const label = `${seconds < 0 ? 'Back' : 'Forward'} ${Math.abs(seconds)} Seconds`;
  return (
    <Button
      variant="ghost"
      size="icon-lg"
      aria-label={label}
      title={label}
      onClick={() => seek(seconds)}
      className={cn(transport, 'before:inset-0 @lg:before:-inset-2')}
    >
      <SkipIcon seconds={seconds} />
    </Button>
  );
}

function SkipIcon({ seconds }: { seconds: number }) {
  const Icon = seconds < 0 ? RotateCcw : RotateCw;
  return (
    <>
      {' '}
      <Icon aria-hidden className="size-7 @lg:size-8" strokeWidth={1.7} />
      <span aria-hidden className="absolute text-[10px] font-bold @lg:text-xs">
        {Math.abs(seconds)}
      </span>
    </>
  );
}

type Placement = 'start' | 'center' | 'end' | 'left-of-center' | 'right-of-center';

function Hint({
  show,
  keys,
  hintAbove = false,
  className,
  children,
}: {
  show: boolean;
  // A single key centred over the control, or keys placed at its start, centre and end.
  keys: string | [string, Placement][];
  // Bottom controls and playback shortcuts show their hints above the control.
  hintAbove?: boolean;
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
              hintAbove ? 'bottom-[calc(100%+0.25rem)]' : 'top-[calc(100%+0.25rem)]',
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
