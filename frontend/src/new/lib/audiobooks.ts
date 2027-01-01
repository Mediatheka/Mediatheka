import { create } from 'zustand';
import { objectData, requestJson, settingsError } from './settings';

// The audiobooks page: the client of /api/audiobooks/ and the pure rules the page shows books by.

type BookStatus = 'queued' | 'downloading' | 'ready' | 'needs_details' | 'error';
export type SourceKind = 'video' | 'playlist' | 'list';
export type PartOrder = 'playlist' | 'reversed';

export type Details = {
  title: string;
  author: string | null;
  narrator: string | null;
  series: string | null;
  volume: string | null;
  year: number | null;
  language: string | null;
  description: string;
};

type Progress = {
  youtube_id: string | null;
  part: number;
  position: number;
  finished: boolean;
  listened: number;
  updated_at: string;
};

export type BookSummary = Omit<Details, 'description'> & {
  id: number;
  source_kind: SourceKind;
  playlist_id: string | null;
  youtube_title: string;
  channel_name: string | null;
  follow: boolean;
  part_order: PartOrder;
  unfinished: boolean;
  status: BookStatus;
  error: string | null;
  needs_details: boolean;
  part_count: number;
  ready_parts: number;
  skipped_parts: number;
  duration: number;
  chapter_count: number;
  cover_youtube_id: string | null;
  cover_url: string;
  created_at: string;
  updated_at: string;
  progress: Progress | null;
};

export type Part = {
  position: number;
  /** The part's place in the playlist or pasted list; later parts continue it in reading order. */
  source_position: number;
  youtube_id: string;
  title: string | null;
  duration: number | null;
  chapters: { start: number; end: number; title: string | null }[];
  status: 'pending' | 'downloading' | 'ready' | 'skipped_unavailable' | 'error';
  error: string | null;
  file_name: string | null;
  stream_url: string | null;
};

export type BookDetail = BookSummary & {
  description: string;
  folder: string;
  library_folder: string;
  parts: Part[];
};

export type ProposedPart = {
  youtube_id: string;
  title: string | null;
  duration: number | null;
  chapter_count: number | null;
  available: boolean;
};

export type Proposal = {
  source_kind: SourceKind;
  playlist_id: string | null;
  youtube_title: string;
  channel_name: string | null;
  details: Details;
  needs_details: boolean;
  part_order: PartOrder;
  parts: ProposedPart[];
  folder: string;
  files: string[];
};

export type Library = {
  available: boolean;
  reason: string | null;
  root: string;
  books: BookSummary[];
};

const isBook = (value: unknown): value is BookSummary => {
  const book = value as Record<string, unknown> | null;
  return (
    !!book &&
    typeof book.id === 'number' &&
    typeof book.title === 'string' &&
    typeof book.status === 'string' &&
    typeof book.part_count === 'number' &&
    typeof book.cover_url === 'string'
  );
};

/** @public Loaded by new-audiobooks.mjs through VM. */
export function validateLibrary(value: unknown): Library {
  const record = objectData(value);
  if (!Array.isArray(record.books) || !record.books.every(isBook))
    throw new Error('Invalid audiobook list returned by server.');
  return {
    available: record.available === true,
    reason: typeof record.reason === 'string' ? record.reason : null,
    root: typeof record.root === 'string' ? record.root : '/media/audiobooks',
    books: record.books,
  };
}

/** @public Loaded by new-audiobooks.mjs through VM. */
export function validateBook(value: unknown): BookDetail {
  const record = objectData(value);
  if (!isBook(value) || !Array.isArray(record.parts) || typeof record.library_folder !== 'string')
    throw new Error('Invalid audiobook returned by server.');
  return record as BookDetail;
}

/** @public Loaded by new-audiobooks.mjs through VM. */
export function validateProposal(value: unknown): Proposal {
  const record = objectData(value);
  if (
    !['video', 'playlist', 'list'].includes(record.source_kind as string) ||
    !Array.isArray(record.parts) ||
    !record.details ||
    typeof record.folder !== 'string' ||
    !Array.isArray(record.files)
  )
    throw new Error('Invalid lookup returned by server.');
  return record as Proposal;
}

const BASE = '/api/audiobooks/';
const bookPath = (id: number, rest = '') => `${BASE}${id}/${rest}`;
const json = (method: string, body: unknown): RequestInit => ({
  method,
  body: JSON.stringify(body),
});

export const loadLibrary = async (signal?: AbortSignal) =>
  validateLibrary(await requestJson(BASE, { signal }));
export const loadBook = async (id: number, signal?: AbortSignal) =>
  validateBook(await requestJson(bookPath(id), { signal }, isBook));
/** The account's books in progress, the most recently listened first. */
export async function loadContinue(signal?: AbortSignal): Promise<BookSummary[]> {
  const record = objectData(await requestJson(`${BASE}continue/`, { signal }));
  if (!Array.isArray(record.books) || !record.books.every(isBook))
    throw new Error('Invalid audiobook list returned by server.');
  return record.books;
}
export type ProgressChange = { youtube_id?: string; position?: number; finished?: boolean };
/** keepalive: the save outlives a page being hidden or closed. */
export const saveProgress = async (id: number, change: ProgressChange, keepalive = false) =>
  objectData(
    await requestJson(bookPath(id, 'progress/'), {
      ...json('PUT', change),
      ...(keepalive ? { keepalive } : {}),
    }),
  );
export const lookUp = async (links: string) =>
  validateProposal(await requestJson(`${BASE}lookup/`, json('POST', { links })));

export type PreviewPart = { youtube_id: string; title: string | null };
export const previewFolder = async (
  source_kind: SourceKind,
  details: Details,
  parts: PreviewPart[],
  signal?: AbortSignal,
) => {
  const answer = objectData(
    await requestJson(`${BASE}preview/`, {
      ...json('POST', { source_kind, details, parts }),
      signal,
    }),
  );
  if (typeof answer.folder !== 'string' || !Array.isArray(answer.files))
    throw new Error('Invalid folder preview returned by server.');
  return { folder: answer.folder, files: answer.files as string[] };
};

/** The book the add flow makes of a proposal; parts stay in the source's order, the server applies part_order. */
export function createRequest(
  proposal: Proposal,
  details: Details,
  options: { part_order: PartOrder; follow: boolean },
) {
  const playlist = proposal.source_kind === 'playlist';
  return {
    source_kind: proposal.source_kind,
    playlist_id: proposal.playlist_id,
    youtube_title: proposal.youtube_title,
    channel_name: proposal.channel_name,
    parts: proposal.parts.map(({ youtube_id, title, duration, available }) => ({
      youtube_id,
      title,
      duration,
      available,
    })),
    details,
    ...(playlist ? { part_order: options.part_order, follow: options.follow } : {}),
  };
}

export const createBook = async (body: ReturnType<typeof createRequest>) =>
  validateBook(await requestJson(BASE, json('POST', body), isBook));
export const updateBook = async (id: number, update: Partial<Details> & { follow?: boolean }) =>
  validateBook(await requestJson(bookPath(id), json('PATCH', update), isBook));
export const orderBook = async (id: number, youtube_ids: string[], part_order?: PartOrder) =>
  validateBook(
    await requestJson(
      bookPath(id, 'order/'),
      json('PUT', part_order ? { youtube_ids, part_order } : { youtube_ids }),
      isBook,
    ),
  );
export const appendParts = async (id: number, parts: ProposedPart[]) =>
  validateBook(
    await requestJson(
      bookPath(id, 'parts/'),
      json('POST', {
        parts: parts.map(({ youtube_id, title, duration, available }) => ({
          youtube_id,
          title,
          duration,
          available,
        })),
      }),
      isBook,
    ),
  );
/** The book to keep: one audio file, or a ZIP of its parts. */
export const fileUrl = (id: number) => bookPath(id, 'file/');
/** Every part is on the server or unavailable on YouTube, as the server asks before it hands the book out. */
export const canDownloadFile = (book: BookDetail) =>
  book.parts.some(part => part.status === 'ready') &&
  book.parts.every(part => part.status === 'ready' || part.status === 'skipped_unavailable');
export const downloadAgain = (id: number) =>
  requestJson(bookPath(id, 'download/'), { method: 'POST' });
export const deleteBook = (id: number) => requestJson(bookPath(id), { method: 'DELETE' });
export const removePart = async (id: number, youtubeId: string) =>
  validateBook(
    await requestJson(
      bookPath(id, `parts/${encodeURIComponent(youtubeId)}/`),
      { method: 'DELETE' },
      isBook,
    ),
  );

/** Whether the server has audiobooks turned on, from /api/health/features/; unknown until asked. */
export const useAudiobooksFeature = create<{ enabled: boolean | undefined; error: string }>(() => ({
  enabled: undefined,
  error: '',
}));

/** @public Loaded by new-audiobooks.mjs through VM. */
export function audiobooksEnabled(value: unknown): boolean {
  const features = objectData(objectData(value).features ?? {});
  const audiobooks = features.audiobooks as Record<string, unknown> | undefined;
  return audiobooks?.enabled === true;
}

/** Asks the server; a failure keeps the state unknown and names the error. */
export async function loadAudiobooksFeature(): Promise<boolean | undefined> {
  useAudiobooksFeature.setState({ error: '' });
  try {
    const enabled = audiobooksEnabled(await requestJson('/api/health/features/'));
    useAudiobooksFeature.setState({ enabled, error: '' });
    return enabled;
  } catch (caught) {
    useAudiobooksFeature.setState({ error: settingsError(caught) });
    return undefined;
  }
}

// What the page shows.

export type Listening = 'new' | 'progress' | 'finished';

/** @public Loaded by new-audiobooks.mjs through VM. */
export function listening(book: BookSummary): Listening {
  if (book.progress?.finished) return 'finished';
  return book.progress && book.progress.listened > 0 ? 'progress' : 'new';
}

export function listenedPercent(book: BookSummary) {
  if (book.progress?.finished) return 100;
  if (!book.progress || book.duration <= 0) return 0;
  return Math.min(100, Math.max(0, Math.round((100 * book.progress.listened) / book.duration)));
}

export type Filter = 'all' | Listening;
export type Sort = 'recent' | 'title' | 'author' | 'length' | 'progress';

/** @public Loaded by new-audiobooks.mjs through VM. */
export function shownBooks(
  books: BookSummary[],
  { filter, sort, query }: { filter: Filter; sort: Sort; query: string },
): BookSummary[] {
  const words = query.toLocaleLowerCase().match(/[+-]?"[^"]*"?|\S+/g) ?? [];
  const text = (book: BookSummary) =>
    [book.title, book.author, book.narrator, book.series]
      .filter(Boolean)
      .join(' ')
      .toLocaleLowerCase();
  const compare = {
    recent: (a: BookSummary, b: BookSummary) => b.created_at.localeCompare(a.created_at),
    title: (a: BookSummary, b: BookSummary) => a.title.localeCompare(b.title),
    author: (a: BookSummary, b: BookSummary) =>
      (a.author ?? '').localeCompare(b.author ?? '') || a.title.localeCompare(b.title),
    progress: (a: BookSummary, b: BookSummary) => listenedPercent(b) - listenedPercent(a),
    length: (a: BookSummary, b: BookSummary) => b.duration - a.duration,
  }[sort];
  return books
    .filter(book => filter === 'all' || listening(book) === filter)
    .filter(book =>
      words.every(
        word =>
          text(book).includes(word.replace(/^[+-]/, '').replaceAll('"', '')) !==
          word.startsWith('-'),
      ),
    )
    .sort(compare);
}

export type StatusView = {
  label: string;
  tone: 'secondary' | 'destructive';
  /** Downloaded parts of all, while downloading. */
  ready?: { done: number; total: number };
};

/** @public Loaded by new-audiobooks.mjs through VM. */
export function statusView(book: BookSummary): StatusView {
  const done = book.ready_parts + book.skipped_parts;
  switch (book.status) {
    case 'downloading':
      return {
        label: `Downloading ${done}/${book.part_count}`,
        tone: 'secondary',
        ready: { done, total: book.part_count },
      };
    case 'queued':
      return { label: 'Queued', tone: 'secondary' };
    case 'error':
      return { label: 'Error', tone: 'destructive' };
    case 'needs_details':
      return { label: 'Needs Details', tone: 'destructive' };
    default:
      // Ready but not in the library yet: its download still has parts to finish.
      return book.unfinished
        ? { label: 'Unfinished', tone: 'secondary' }
        : { label: 'Ready', tone: 'secondary' };
  }
}

/** Busy books are refreshed until their download settles. */
export const busy = (book: BookSummary) =>
  book.status === 'queued' || book.status === 'downloading';

/** @public Loaded by new-audiobooks.mjs through VM. */
export function duration(seconds: number): string {
  const minutes = Math.round(seconds / 60);
  const hours = Math.floor(minutes / 60);
  return hours ? `${hours} h ${minutes % 60} min` : `${minutes} min`;
}

/** @public Loaded by new-audiobooks.mjs through VM. */
export function clock(seconds: number): string {
  const s = Math.max(0, Math.floor(seconds));
  return `${Math.floor(s / 3600)}:${String(Math.floor((s % 3600) / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
}

export type OrderKind = PartOrder | 'manual';

const bySource = (parts: Part[]) =>
  [...parts].sort((a, b) => a.source_position - b.source_position);

/** @public Loaded by new-audiobooks.mjs through VM. The reading order of a preset, from the parts' source places. */
export function presetOrder(parts: Part[], kind: PartOrder): string[] {
  const ids = bySource(parts).map(part => part.youtube_id);
  return kind === 'reversed' ? ids.reverse() : ids;
}

/** @public Loaded by new-audiobooks.mjs through VM. Which preset the current reading order is, or manual. */
export function orderKind(parts: Part[]): OrderKind {
  const current = [...parts].sort((a, b) => a.position - b.position).map(part => part.youtube_id);
  for (const kind of ['playlist', 'reversed'] as const)
    if (presetOrder(parts, kind).every((id, index) => id === current[index])) return kind;
  return 'manual';
}

export type RowBox = { top: number; height: number };

/**
 * Where a row dragged dy pixels from its place lands: the number of other rows whose middle lies above the dragged
 * row's middle, as a place for placed().
 */
export function dropIndex(rows: readonly RowBox[], from: number, dy: number): number {
  const dragged = rows[from];
  if (!dragged) return from;
  const middle = dragged.top + dragged.height / 2 + dy;
  return rows.filter((row, index) => index !== from && row.top + row.height / 2 < middle).length;
}

/** How far a row moves aside while the row at from is held over place to: up or down by the held row's height. */
export function dragShift(
  rows: readonly RowBox[],
  index: number,
  from: number,
  to: number,
): number {
  const height = rows[from]?.height ?? 0;
  if (from < to && index > from && index <= to) return -height;
  if (to < from && index >= to && index < from) return height;
  return 0;
}

/** Where the held row's place opens, relative to its own: the rows it passes, added up. */
export function slotOffset(rows: readonly RowBox[], from: number, to: number): number {
  const passed = (index: number) => rows[index]?.height ?? 0;
  let offset = 0;
  for (let index = from + 1; index <= to; index++) offset += passed(index);
  for (let index = to; index < from; index++) offset -= passed(index);
  return offset;
}

/** The item at from taken out and put at to; the same array when either is outside the list or they are equal. */
export function placed<T>(items: T[], from: number, to: number): T[] {
  if (from === to || from < 0 || to < 0 || from >= items.length || to >= items.length) return items;
  const next = [...items];
  const [item] = next.splice(from, 1);
  next.splice(to, 0, item as T);
  return next;
}

/** A form's text, as the API takes details: blank optional fields are null, the year a number. */
export type DetailsDraft = Record<Exclude<keyof Details, 'year'>, string> & { year: string };

export const draftOf = (details: Details): DetailsDraft => ({
  title: details.title,
  author: details.author ?? '',
  narrator: details.narrator ?? '',
  series: details.series ?? '',
  volume: details.volume ?? '',
  year: details.year === null ? '' : String(details.year),
  language: details.language ?? '',
  description: details.description,
});

/** A language as the API takes it: an ISO 639 code, optionally with a region or script, such as de-AT. */
export const LANGUAGE_CODE = /^[a-z]{2,3}(-[A-Za-z0-9]{2,8})?$/;

/** @public Loaded by new-audiobooks.mjs through VM. Throws the first field error, in the form's words. */
export function detailsOf(draft: DetailsDraft): Details {
  const optional = (value: string) => value.trim() || null;
  const title = draft.title.trim();
  if (!title) throw new Error('Enter a title.');
  const year = draft.year.trim();
  if (year && !/^\d{1,4}$/.test(year)) throw new Error('Enter the year as up to four digits.');
  const volume = draft.volume.trim();
  if (volume.length > 16) throw new Error('Enter a volume of at most 16 characters.');
  const language = draft.language.trim();
  if (language && !LANGUAGE_CODE.test(language))
    throw new Error('Enter the language as a code such as en, de or de-AT.');
  return {
    title,
    author: optional(draft.author),
    narrator: optional(draft.narrator),
    series: optional(draft.series),
    volume: volume || null,
    year: year ? Number(year) : null,
    language: language || null,
    description: draft.description,
  };
}

/** The YouTube page a book came from. */
export function sourceUrl(
  book: Pick<BookSummary, 'source_kind' | 'playlist_id' | 'cover_youtube_id'>,
) {
  if (book.source_kind === 'playlist' && book.playlist_id)
    return `https://www.youtube.com/playlist?list=${encodeURIComponent(book.playlist_id)}`;
  if (book.source_kind === 'video' && book.cover_youtube_id)
    return `https://www.youtube.com/watch?v=${encodeURIComponent(book.cover_youtube_id)}`;
  return null;
}
