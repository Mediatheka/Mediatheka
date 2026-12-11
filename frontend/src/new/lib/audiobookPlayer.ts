import { create } from 'zustand';
import { loadBook, type BookDetail, type Part } from './audiobooks';

// The audiobook player: what plays, from where, and the rules for moving through a book's parts and
// chapters. The player bar owns the audio element; this store lets any page start or stop it.

export const SPEEDS = [0.75, 1, 1.25, 1.5, 1.75, 2] as const;
export const SKIP_SECONDS = 30;
/** How often progress is saved while playing. */
export const SAVE_EVERY_MS = 15_000;
const SPEED_KEY = 'audiobook-speed';

/** A place in a book: the playable part (index into playableParts) and seconds into it. */
export type Spot = { index: number; time: number };

/** The parts that can play, in reading order. */
export function playableParts(book: Pick<BookDetail, 'parts'>): Part[] {
  return book.parts
    .filter(part => part.status === 'ready' && part.stream_url)
    .sort((a, b) => a.position - b.position);
}

/**
 * Where listening starts: the saved part and time; the start for a book not started or finished; the next playable
 * part when the saved one cannot play (not downloaded, or removed). Null when nothing can play.
 */
export function resumeSpot(book: Pick<BookDetail, 'parts' | 'progress'>): Spot | null {
  const parts = playableParts(book);
  if (parts.length === 0) return null;
  const progress = book.progress;
  if (!progress || progress.finished) return { index: 0, time: 0 };
  const index = parts.findIndex(part => part.youtube_id === progress.youtube_id);
  if (index >= 0) return { index, time: progress.position };
  const after = parts.findIndex(part => part.position > progress.part);
  return { index: Math.max(0, after), time: 0 };
}

/**
 * seconds back or forward from a spot, across part boundaries: length(i) is part i's length when known. An unknown
 * length stops the step at that part's edge.
 */
export function stepped(
  count: number,
  spot: Spot,
  seconds: number,
  length: (index: number) => number | null,
): Spot {
  let { index } = spot;
  let time = spot.time + seconds;
  while (time < 0 && index > 0) {
    const previous = length(index - 1);
    if (previous === null) break;
    index -= 1;
    time += previous;
  }
  time = Math.max(0, time);
  while (index < count - 1) {
    const current = length(index);
    if (current === null || time < current) break;
    time -= current;
    index += 1;
  }
  const last = length(index);
  return { index, time: last === null ? time : Math.min(time, last) };
}

type Chapter = Part['chapters'][number];

/** The chapter playing at time, or -1 before the first. */
export function chapterAt(chapters: readonly Chapter[], time: number): number {
  let found = -1;
  chapters.forEach((chapter, index) => {
    if (chapter.start <= time + 0.5) found = index;
  });
  return found;
}

/**
 * "Previous": the start of the chapter (or part) playing, or of the one before when that start is under 3 s back.
 * A part without chapters counts as one chapter.
 */
export function previousSpot(parts: readonly Part[], spot: Spot): Spot {
  const chapters = parts[spot.index]?.chapters ?? [];
  const current = chapterAt(chapters, spot.time);
  const start = current >= 0 ? (chapters[current]?.start ?? 0) : 0;
  if (spot.time - start > 3) return { index: spot.index, time: start };
  if (current > 0) return { index: spot.index, time: chapters[current - 1]?.start ?? 0 };
  if (spot.index > 0) {
    const before = parts[spot.index - 1]?.chapters ?? [];
    return { index: spot.index - 1, time: before.at(-1)?.start ?? 0 };
  }
  return { index: 0, time: 0 };
}

/** "Next": the next chapter, else the next part's start; null at the last. */
export function nextSpot(parts: readonly Part[], spot: Spot): Spot | null {
  const chapters = parts[spot.index]?.chapters ?? [];
  const next = chapters[chapterAt(chapters, spot.time) + 1];
  if (next) return { index: spot.index, time: next.start };
  return spot.index < parts.length - 1 ? { index: spot.index + 1, time: 0 } : null;
}

/** Whether a part is the book's last to listen to: none after it may still download. */
export function bookEnds(book: Pick<BookDetail, 'parts'>, part: Pick<Part, 'position'>): boolean {
  return !book.parts.some(
    other => other.position > part.position && other.status !== 'skipped_unavailable',
  );
}

/** A remembered speed, or 1×. */
export function readSpeed(storage: Pick<Storage, 'getItem'> | undefined = globalThis.localStorage) {
  const value = Number(storage?.getItem(SPEED_KEY));
  return (SPEEDS as readonly number[]).includes(value) ? value : 1;
}
export function storeSpeed(
  speed: number,
  storage: Pick<Storage, 'setItem'> | undefined = globalThis.localStorage,
) {
  storage?.setItem(SPEED_KEY, String(speed));
}

type PlayerState = {
  book: BookDetail | null;
  start: Spot | null;
  /** A new one for each book started, so the bar starts afresh. */
  session: number;
  /** Counts saved progress, so pages showing progress read it again. */
  saved: number;
  /** Whether the bar's audio is playing; only the bar's audio events write it. */
  playing: boolean;
  /** The latest play or pause asked of the bar from elsewhere (a card, the book panel); serial tells requests apart. */
  request: { action: 'play' | 'pause'; serial: number } | null;
};

export const useAudiobookPlayer = create<PlayerState>(() => ({
  book: null,
  start: null,
  session: 0,
  saved: 0,
  playing: false,
  request: null,
}));

const ask = (action: 'play' | 'pause') =>
  useAudiobookPlayer.setState(state => ({
    request: { action, serial: (state.request?.serial ?? 0) + 1 },
  }));

/** Whether this book plays in the bar now: every play control for it shows Pause. */
export const useBookPlaying = (id: number) =>
  useAudiobookPlayer(state => state.playing && state.book?.id === id);

/** Pauses the bar; it keeps the book and its place. */
export function pauseBook() {
  ask('pause');
}

/**
 * Plays a book from a spot, by default where the account left off; false when nothing can play.
 * @public Called by new-audiobook-player.mjs.
 */
export function playBook(book: BookDetail, from?: Spot): boolean {
  const start = from ?? resumeSpot(book);
  if (!start) return false;
  useAudiobookPlayer.setState(state => ({
    book,
    start,
    session: state.session + 1,
    playing: false,
    request: null,
  }));
  return true;
}

export function closePlayer() {
  useAudiobookPlayer.setState({ book: null, start: null, playing: false, request: null });
}

export function noteSaved() {
  useAudiobookPlayer.setState(state => ({ saved: state.saved + 1 }));
}

/**
 * Plays a book where the account left off: the book in the bar goes on from where it is; any other is read afresh
 * first, so its progress is the latest saved. False when nothing of it can play yet.
 */
export async function resumeBook(id: number): Promise<boolean> {
  if (useAudiobookPlayer.getState().book?.id === id) {
    ask('play');
    return true;
  }
  return playBook(await loadBook(id));
}
