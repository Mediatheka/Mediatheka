import { Pause, Play, RotateCcw, RotateCw, SkipBack, SkipForward, X } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { clock, saveProgress, type BookDetail, type Part } from '../lib/audiobooks';
import {
  chapterAt,
  closePlayer,
  nextSpot,
  noteSaved,
  playableParts,
  previousSpot,
  readSpeed,
  SAVE_EVERY_MS,
  SKIP_SECONDS,
  SPEEDS,
  bookEnds,
  stepped,
  storeSpeed,
  useAudiobookPlayer,
  type Spot,
} from '../lib/audiobookPlayer';
import NewRoutes from '../routes';
import { Button } from '../ui/button';
import { NativeSelect } from '../ui/native-select';
import { Slider } from '../ui/slider';
import { Cover } from './AudiobookSheet';

/** The player bar while a book plays; it stays mounted across pages, so playback goes on while navigating. */
export function AudiobookPlayer() {
  const book = useAudiobookPlayer(state => state.book);
  const start = useAudiobookPlayer(state => state.start);
  const session = useAudiobookPlayer(state => state.session);
  if (!book || !start) return null;
  return (
    <>
      {/* The bar is pinned to the viewport: the page ends with its measured height, so nothing hides behind it. */}
      <div aria-hidden="true" style={{ height: 'var(--audiobook-player-height, 0px)' }} />
      <PlayerBar key={session} book={book} start={start} />
    </>
  );
}

const chapterName = (chapter: Part['chapters'][number], index: number) =>
  chapter.title || `Chapter ${index + 1}`;

/** @public Rendered by new-audiobook-player.mjs. */
export function PlayerBar({ book, start }: { book: BookDetail; start: Spot }) {
  const [parts] = useState(() => playableParts(book));
  const audio = useRef<HTMLAudioElement>(null);
  const [index, setIndex] = useState(start.index);
  const [time, setTime] = useState(start.time);
  const [length, setLength] = useState<number | null>(parts[start.index]?.duration ?? null);
  // The store holds it, so every play control for this book shows the same state.
  const playing = useAudiobookPlayer(state => state.playing);
  const setPlaying = (value: boolean) => useAudiobookPlayer.setState({ playing: value });
  const [speed, setSpeed] = useState(readSpeed);
  const [error, setError] = useState('');
  // Where the next loaded part starts; the bar was started by a click, so it plays until paused.
  const pending = useRef<number | null>(start.time);
  const wantPlay = useRef(true);
  const lastSave = useRef(0);
  // Listening again clears "finished" with the first save.
  const finished = useRef(book.progress?.finished === true);
  const part = parts[index];
  const chapters = part?.chapters ?? [];
  const chapter = chapterAt(chapters, time);
  const lengthOf = (at: number) => (at === index ? length : (parts[at]?.duration ?? null));

  const persist = (
    target: Part | undefined,
    position: number,
    extra: { finished?: boolean } = {},
    keepalive = false,
  ) => {
    if (!target) return;
    lastSave.current = Date.now();
    // Only listening clears it: leaving the page after the end keeps the book finished.
    const clear = finished.current && extra.finished === undefined && !keepalive;
    finished.current = extra.finished ?? (clear ? false : finished.current);
    void saveProgress(
      book.id,
      {
        youtube_id: target.youtube_id,
        position: Math.round(Math.max(0, position) * 10) / 10,
        ...(clear ? { finished: false } : extra),
      },
      keepalive,
    )
      .then(noteSaved)
      .catch(() => {});
  };
  const here = (element = audio.current) => pending.current ?? element?.currentTime ?? time;
  const save = (extra?: { finished?: boolean }, keepalive = false) =>
    persist(part, here(), extra, keepalive);

  const goTo = (spot: Spot) => {
    const element = audio.current;
    if (spot.index === index) {
      // Still loading: the seek waits for it, as the start does.
      if (pending.current !== null) pending.current = spot.time;
      else if (element) element.currentTime = spot.time;
      setTime(spot.time);
      return;
    }
    const next = parts[spot.index];
    if (!next) return;
    pending.current = spot.time;
    setIndex(spot.index);
    setTime(spot.time);
    setLength(next.duration);
    setError('');
    persist(next, spot.time);
  };
  const skip = (seconds: number) =>
    goTo(stepped(parts.length, { index, time: here() }, seconds, lengthOf));
  const previous = () => goTo(previousSpot(parts, { index, time: here() }));
  const nextPlace = nextSpot(parts, { index, time });
  const next = () => {
    const spot = nextSpot(parts, { index, time: here() });
    if (spot) goTo(spot);
  };
  const play = () => {
    wantPlay.current = true;
    void audio.current?.play().catch(() => setPlaying(false));
  };
  const pause = () => {
    wantPlay.current = false;
    audio.current?.pause();
  };
  const toggle = () => (audio.current?.paused === false ? pause() : play());

  // Handlers for listeners outside React (the page being hidden, the lock screen) see the latest state.
  const actions = useRef<{
    save: typeof save;
    skip: typeof skip;
    previous: typeof previous;
    next: typeof next;
    play: typeof play;
    pause: typeof pause;
    goTo: typeof goTo;
    leave: (element: HTMLAudioElement | null) => void;
  }>({ save, skip, previous, next, play, pause, goTo, leave: () => {} });
  useEffect(() => {
    actions.current = {
      save,
      skip,
      previous,
      next,
      play,
      pause,
      goTo,
      leave: element => {
        if (element) persist(part, here(element), {}, true);
      },
    };
  });
  useEffect(() => {
    const element = audio.current;
    const hidden = () => {
      if (document.visibilityState === 'hidden') actions.current.save(undefined, true);
    };
    const leaving = () => actions.current.save(undefined, true);
    document.addEventListener('visibilitychange', hidden);
    window.addEventListener('pagehide', leaving);
    return () => {
      document.removeEventListener('visibilitychange', hidden);
      window.removeEventListener('pagehide', leaving);
      // Closed, or another book started: where this one stopped is kept.
      actions.current.leave(element);
    };
  }, []);

  // Play or pause asked elsewhere (a card, the book panel): the book goes on from where it is, or stops there.
  const request = useAudiobookPlayer(state => state.request);
  const handled = useRef(request?.serial);
  useEffect(() => {
    if (!request || request.serial === handled.current) return;
    handled.current = request.serial;
    actions.current[request.action]();
  }, [request]);
  // The bar's height, so the book panel ends above it and the bar stays usable while the panel is open.
  const bar = useRef<HTMLElement>(null);
  useEffect(() => {
    const element = bar.current;
    const root = document.documentElement;
    if (!element || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(() =>
      root.style.setProperty('--audiobook-player-height', `${element.offsetHeight}px`),
    );
    observer.observe(element);
    return () => {
      observer.disconnect();
      root.style.removeProperty('--audiobook-player-height');
    };
  }, []);

  const chapterTitle = chapter >= 0 ? chapterName(chapters[chapter]!, chapter) : null;
  useEffect(() => {
    if (!('mediaSession' in navigator) || !part) return;
    const session = navigator.mediaSession;
    session.metadata = new MediaMetadata({
      title: chapterTitle ?? part.title ?? book.title,
      artist: book.author ?? '',
      album: book.title,
      artwork: [{ src: book.cover_url }],
    });
    const handlers: [MediaSessionAction, MediaSessionActionHandler][] = [
      ['play', () => actions.current.play()],
      ['pause', () => actions.current.pause()],
      ['seekbackward', details => actions.current.skip(-(details.seekOffset ?? SKIP_SECONDS))],
      ['seekforward', details => actions.current.skip(details.seekOffset ?? SKIP_SECONDS)],
      ['previoustrack', () => actions.current.previous()],
      ['nexttrack', () => actions.current.next()],
      [
        'seekto',
        details => {
          if (details.seekTime !== undefined)
            actions.current.goTo({ index, time: details.seekTime });
        },
      ],
    ];
    for (const [action, handler] of handlers) {
      try {
        session.setActionHandler(action, handler);
      } catch {
        // Not every browser knows every action.
      }
    }
    return () => {
      for (const [action] of handlers) {
        try {
          session.setActionHandler(action, null);
        } catch {
          // As above.
        }
      }
    };
  }, [book, part, index, chapterTitle]);

  if (!part) return null;
  const shownLength = length ?? part.duration ?? 0;
  const where = [
    parts.length > 1 || book.part_count > 1 ? `Part ${part.position} of ${book.part_count}` : null,
    chapterTitle,
  ]
    .filter(Boolean)
    .join(' · ');
  const unit = chapters.length > 1 ? 'chapter' : 'part';
  return (
    <section
      ref={bar}
      aria-label="Audiobook player"
      data-audiobook-player=""
      className="fixed inset-x-0 bottom-0 z-[45] border-t bg-background/95 px-4 py-2 shadow-lg backdrop-blur"
    >
      <div className="mx-auto flex max-w-screen-2xl flex-wrap items-center gap-x-3 gap-y-2">
        <Cover book={book} className="size-12" />
        <div className="min-w-0 flex-1 basis-56">
          <Link
            to={`${NewRoutes.Audiobooks}?book=${book.id}`}
            className="block truncate text-sm font-medium underline-offset-4 hover:underline"
          >
            {book.title}
          </Link>
          <p className="truncate text-xs text-muted-foreground">
            {book.author || 'Unknown author'}
            {where && ` · ${where}`}
          </p>
          <div className="mt-1 flex items-center gap-2 text-xs text-muted-foreground tabular-nums">
            <span aria-hidden="true">{clock(time)}</span>
            <Slider
              value={[Math.min(time, shownLength)]}
              max={Math.max(1, shownLength)}
              step={5}
              thumbLabel={`Position in ${part.title ?? 'this part'}`}
              thumbValueText={`${clock(time)} of ${clock(shownLength)}`}
              onValueChange={([value]) => value !== undefined && goTo({ index, time: value })}
            />
            <span aria-hidden="true">{clock(shownLength)}</span>
          </div>
        </div>
        <div className="flex items-center gap-1">
          <Button variant="ghost" size="icon" aria-label={`Previous ${unit}`} onClick={previous}>
            <SkipBack aria-hidden="true" />
          </Button>
          <Button
            variant="ghost"
            size="icon"
            aria-label={`Back ${SKIP_SECONDS} seconds`}
            onClick={() => skip(-SKIP_SECONDS)}
          >
            <RotateCcw aria-hidden="true" />
          </Button>
          <Button size="icon" aria-label={playing ? 'Pause' : 'Play'} onClick={toggle}>
            {playing ? <Pause aria-hidden="true" /> : <Play aria-hidden="true" />}
          </Button>
          <Button
            variant="ghost"
            size="icon"
            aria-label={`Forward ${SKIP_SECONDS} seconds`}
            onClick={() => skip(SKIP_SECONDS)}
          >
            <RotateCw aria-hidden="true" />
          </Button>
          <Button
            variant="ghost"
            size="icon"
            aria-label={`Next ${unit}`}
            disabled={!nextPlace}
            onClick={next}
          >
            <SkipForward aria-hidden="true" />
          </Button>
        </div>
        {chapters.length > 1 && (
          <NativeSelect
            aria-label="Chapter"
            value={String(Math.max(0, chapter))}
            onChange={event =>
              goTo({ index, time: chapters[Number(event.target.value)]?.start ?? 0 })
            }
          >
            {chapters.map((item, at) => (
              <option key={at} value={at}>
                {chapterName(item, at)}
              </option>
            ))}
          </NativeSelect>
        )}
        <NativeSelect
          aria-label="Speed"
          value={String(speed)}
          onChange={event => {
            const value = Number(event.target.value);
            setSpeed(value);
            storeSpeed(value);
            if (audio.current) audio.current.playbackRate = value;
          }}
        >
          {SPEEDS.map(value => (
            <option key={value} value={value}>
              {value}×
            </option>
          ))}
        </NativeSelect>
        <Button variant="ghost" size="icon" aria-label="Close player" onClick={closePlayer}>
          <X aria-hidden="true" />
        </Button>
      </div>
      {error && (
        <p role="alert" className="mx-auto max-w-screen-2xl text-sm text-destructive">
          {error}
        </p>
      )}
      <audio
        ref={audio}
        src={part.stream_url ?? undefined}
        preload="auto"
        onLoadedMetadata={event => {
          const element = event.currentTarget;
          element.playbackRate = speed;
          if (pending.current !== null) {
            element.currentTime = Math.min(
              pending.current,
              Number.isFinite(element.duration) ? element.duration : pending.current,
            );
            pending.current = null;
          }
          if (Number.isFinite(element.duration)) setLength(element.duration);
          if (wantPlay.current) void element.play().catch(() => setPlaying(false));
        }}
        onTimeUpdate={event => {
          const element = event.currentTarget;
          if (pending.current !== null) return;
          setTime(element.currentTime);
          if (!element.paused && Date.now() - lastSave.current >= SAVE_EVERY_MS) save();
          if ('mediaSession' in navigator && Number.isFinite(element.duration)) {
            try {
              navigator.mediaSession.setPositionState({
                duration: element.duration,
                playbackRate: element.playbackRate,
                position: Math.min(element.currentTime, element.duration),
              });
            } catch {
              // An inconsistent state from a part still loading.
            }
          }
        }}
        onPlay={() => {
          setPlaying(true);
          if ('mediaSession' in navigator) navigator.mediaSession.playbackState = 'playing';
          if (lastSave.current === 0) lastSave.current = Date.now();
        }}
        onPause={event => {
          setPlaying(false);
          // A new part loading: the bar goes on playing it.
          if (pending.current !== null) return;
          if ('mediaSession' in navigator) navigator.mediaSession.playbackState = 'paused';
          // The end of a part is saved by moving on, or as finished.
          if (event.currentTarget.ended) return;
          wantPlay.current = false;
          save();
        }}
        onEnded={event => {
          if (index < parts.length - 1) return goTo({ index: index + 1, time: 0 });
          wantPlay.current = false;
          // Parts still to download wait: the book is finished only after its last part.
          if (bookEnds(book, part))
            persist(part, event.currentTarget.currentTime, { finished: true });
          else {
            save();
            setError('The next part is not downloaded yet.');
          }
        }}
        onError={() => {
          setPlaying(false);
          setError(`“${part.title ?? 'This part'}” could not be played.`);
        }}
      />
    </section>
  );
}
