import { PlaybackControl, PlaybackIcon } from './PlaybackControl';
import {
  AlertTriangle,
  ArrowUpDown,
  BookHeadphones,
  CircleCheck,
  CircleDashed,
  Clock,
  Download,
  ExternalLink,
  GripVertical,
  ListPlus,
  Pencil,
  Save,
  Search,
  Trash2,
  X,
} from 'lucide-react';
import { useEffect, useRef, useState, type KeyboardEvent, type PointerEvent } from 'react';
import {
  appendParts,
  canDownloadFile,
  clock,
  deleteBook,
  detailsOf,
  downloadAgain,
  draftOf,
  duration,
  fileUrl,
  listening,
  listenedPercent,
  loadBook,
  orderBook,
  orderKind,
  dragShift,
  dropIndex,
  placed,
  presetOrder,
  slotOffset,
  type RowBox,
  removePart,
  saveProgress,
  sourceUrl,
  statusView,
  updateBook,
  type BookDetail,
  type BookSummary,
  type Part,
  type OrderKind,
  type PartOrder,
} from '../lib/audiobooks';
import { settingsError } from '../lib/settings';
import { useRowSave, type RowSave } from '../lib/settingsRow';
import { Badge } from '../ui/badge';
import { Button } from '../ui/button';
import { NativeSelect } from '../ui/native-select';
import { ProgressPie } from './ProgressPie';
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from '../ui/sheet';
import { Switch } from '../ui/switch';
import { Textarea } from '../ui/textarea';
import { DetailsForm, FolderPreview } from './AudiobookForm';
import { useConfirm, type Confirmation } from './useConfirm';
import { useLookup } from '../lib/useLookup';
import {
  pauseBook,
  resumeBook,
  resumeSpot,
  useAudiobookPlayer,
  useBookPlaying,
} from '../lib/audiobookPlayer';
import { countOf } from '../lib/plural';

/**
 * Play, Resume or Listen again for one book, or Pause while it plays in the bar: every play control for a book (its
 * card, its panel) follows the bar, so they never disagree. The label names the action; pressed means it plays.
 * @public Rendered by new-audiobooks.mjs.
 */
export function PlayToggle({
  book,
  onPlay,
  round = false,
  small = false,
  disabled = false,
}: {
  book: BookSummary;
  onPlay: () => void;
  /** A round button over the cover, named with the title; otherwise a text button. */
  round?: boolean;
  small?: boolean;
  disabled?: boolean;
}) {
  const playing = useBookPlaying(book.id);
  const state = listening(book);
  const action = playing
    ? 'Pause'
    : state === 'progress'
      ? 'Resume'
      : state === 'finished'
        ? 'Listen Again'
        : 'Play';
  const replay = state === 'finished';
  const press = () => (playing ? pauseBook() : onPlay());
  return round ? (
    <PlaybackControl
      size={small ? 'compact' : 'cover'}
      playing={playing}
      replay={replay}
      aria-label={`${action} ${book.title}`}
      aria-pressed={playing}
      disabled={disabled}
      onClick={press}
    />
  ) : (
    <Button aria-pressed={playing} disabled={disabled && !playing} onClick={press}>
      <PlaybackIcon aria-hidden="true" playing={playing} replay={replay} />
      {action}
    </Button>
  );
}

export function Cover({ book, className }: { book: BookSummary; className: string }) {
  const src = `${book.cover_url}?v=${encodeURIComponent(book.updated_at)}`;
  // cover.jpg exists once the download has fetched it; until then the book shows a placeholder. The failed address
  // is kept, so a later revision of the book asks again.
  const [failed, setFailed] = useState<string>();
  if (failed === src)
    return (
      <div
        className={`${className} flex shrink-0 items-center justify-center rounded-md bg-muted text-muted-foreground`}
      >
        <BookHeadphones className="size-1/3" aria-hidden="true" />
      </div>
    );
  return (
    <img
      src={src}
      alt=""
      loading="lazy"
      onError={() => setFailed(src)}
      className={`${className} shrink-0 rounded-md bg-muted object-cover`}
    />
  );
}

const statusIcons = {
  Queued: Clock,
  Error: AlertTriangle,
  'Needs Details': AlertTriangle,
  Unfinished: Clock,
  Ready: CircleCheck,
} as const;

export function StatusBadge({ book }: { book: BookSummary }) {
  const view = statusView(book);
  const Icon = view.ready ? Download : statusIcons[view.label as keyof typeof statusIcons];
  return (
    <Badge variant={view.tone}>
      <Icon aria-hidden="true" /> {view.label}
    </Badge>
  );
}

function sourceLabel(book: BookSummary) {
  if (book.source_kind === 'playlist') return 'YouTube Playlist';
  if (book.source_kind === 'list') return 'Your List of Videos';
  return 'YouTube Video';
}

const partStatus: Record<Part['status'], string> = {
  pending: 'Waiting',
  downloading: 'Downloading',
  ready: '',
  skipped_unavailable: 'Unavailable on YouTube · Skipped',
  error: 'Failed',
};

// The part's number as a badge, so a title carrying its own number ("2. The Bronze Age Collapse") stays apart.
const partNumber =
  'inline-flex h-6 min-w-9 shrink-0 items-center justify-center rounded-md bg-muted px-1.5 text-xs font-medium tabular-nums text-muted-foreground';

const partName = (part: Part) => part.title ?? part.youtube_id;

/**
 * The parts in reading order. With remove (administrators), each part of a book with more than one has a trash
 * button; removing deletes its file, so it is confirmed.
 */
/** @public Loaded by new-audiobooks.mjs through VM. */
export function Parts({
  parts,
  remove,
}: {
  parts: Part[];
  remove?: {
    busy: boolean;
    confirm: (options: Confirmation) => Promise<boolean>;
    run: (part: Part) => Promise<unknown>;
  };
}) {
  return (
    <ol className="divide-y rounded-md border text-sm" aria-label="Parts">
      {parts.map(part => (
        <li key={part.youtube_id} className="flex items-center gap-3 px-3 py-2">
          <span className={partNumber}>{part.position}</span>
          <span className="min-w-0 flex-1">
            <span
              className={`block truncate ${part.status === 'skipped_unavailable' ? 'text-muted-foreground italic' : ''}`}
            >
              {partName(part)}
            </span>
            {part.status !== 'ready' && (
              <span className="block text-xs text-muted-foreground">
                {partStatus[part.status]}
                {part.error && ` · ${part.error}`}
              </span>
            )}
          </span>
          {part.status === 'ready' && (
            <CircleCheck className="size-4 text-muted-foreground" aria-label="Downloaded" />
          )}
          <span className="text-muted-foreground tabular-nums">
            {part.duration === null ? '' : clock(part.duration)}
          </span>
          {remove && parts.length > 1 && (
            <Button
              variant="ghost"
              size="icon"
              aria-label={`Remove Part ${part.position}, ${partName(part)}`}
              disabled={remove.busy}
              onClick={async () => {
                if (
                  !(await remove.confirm({
                    title: `Remove Part ${part.position}?`,
                    description: `“${partName(part)}” is removed from the book and its file is deleted; the parts after it move up. A followed playlist does not add it again.`,
                    actionLabel: 'Remove Part',
                    variant: 'destructive',
                    icon: Trash2,
                  }))
                )
                  return;
                await remove.run(part);
              }}
            >
              <Trash2 aria-hidden="true" />
            </Button>
          )}
        </li>
      ))}
    </ol>
  );
}

const reorderHint = 'part-order-hint';

/** Longer than the 200 ms settle transition. */
const SETTLE_FALLBACK_MS = 400;

/**
 * Sorts parts by dragging their grip (mouse, touch or pen), or with the arrow keys while a grip has focus; each
 * move is announced. The whole list is sent as the new reading order.
 */
/** @public Loaded by new-audiobooks.mjs through VM. */
export function Reorder({
  parts,
  row,
  onSave,
  onCancel,
}: {
  parts: Part[];
  row: RowSave;
  onSave: (ids: string[]) => void;
  onCancel: () => void;
}) {
  const [order, setOrder] = useState(parts);
  // The row held by the pointer: where it started, how far it moved, and the place it would land.
  const [drag, setDrag] = useState<{
    from: number;
    to: number;
    startY: number;
    dy: number;
    rows: RowBox[];
    settling: boolean;
  }>();
  // The part last moved with the keyboard: its grip keeps focus when the list is rearranged around it.
  const [keyed, setKeyed] = useState<string>();
  const [announcement, setAnnouncement] = useState('');
  const grips = useRef(new Map<string, HTMLButtonElement>());
  useEffect(() => {
    if (keyed) grips.current.get(keyed)?.focus();
  }, [order, keyed]);
  const announce = (part: Part, index: number) =>
    setAnnouncement(`“${partName(part)}” is now part ${index + 1} of ${order.length}.`);
  const onKey = (event: KeyboardEvent<HTMLButtonElement>, part: Part, index: number) => {
    const to = event.key === 'ArrowUp' ? index - 1 : event.key === 'ArrowDown' ? index + 1 : null;
    if (to === null) return;
    event.preventDefault();
    const next = placed(order, index, to);
    if (next === order) return announce(part, index);
    setOrder(next);
    setKeyed(part.youtube_id);
    announce(part, to);
  };
  // The list holds the pointer while a part is dragged: it stays in place while its rows move, so the capture is
  // never lost to a row React moves. The held row follows the pointer; the others make room.
  const onMove = (event: PointerEvent<HTMLOListElement>) => {
    if (!drag || drag.settling) return;
    const dy = event.clientY - drag.startY;
    setDrag({ ...drag, dy, to: dropIndex(drag.rows, drag.from, dy) });
  };
  // The place a row shows while one is held: where it would be if the held row landed now.
  const landing = (index: number) => {
    if (!drag) return index;
    if (index === drag.from) return drag.to;
    return index + Math.sign(dragShift(drag.rows, index, drag.from, drag.to));
  };
  // A row whose transition never ends (hidden tab, interrupted animation) lands anyway.
  const settleTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => () => clearTimeout(settleTimer.current), []);
  const settle = () => {
    clearTimeout(settleTimer.current);
    if (!drag) return;
    const part = order[drag.from];
    setOrder(placed(order, drag.from, drag.to));
    setDrag(undefined);
    if (part) announce(part, drag.to);
  };
  // Released: the row glides into its place, then the list takes the new order; without motion it lands at once.
  const onDrop = () => {
    if (!drag || drag.settling) return;
    const still = globalThis.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? true;
    const offset = slotOffset(drag.rows, drag.from, drag.to);
    if (still || offset === drag.dy) return settle();
    setDrag({ ...drag, dy: offset, settling: true });
    settleTimer.current = setTimeout(settle, SETTLE_FALLBACK_MS);
  };
  return (
    <section className="space-y-2" aria-label="New Part Order">
      <p id={reorderHint} className="text-sm text-muted-foreground">
        Drag a part by its grip, or focus the grip and press the up and down arrow keys.
      </p>
      <ol
        className="divide-y rounded-md border text-sm"
        onPointerMove={onMove}
        onPointerUp={onDrop}
        onPointerCancel={onDrop}
        onLostPointerCapture={onDrop}
      >
        {order.map((part, index) => (
          <li
            key={part.youtube_id}
            data-part={part.youtube_id}
            className={`flex items-center gap-2 bg-background px-3 py-1 ${
              drag?.from === index
                ? 'relative z-10 rounded-md shadow-lg ring-1 ring-border'
                : drag
                  ? 'transition-transform duration-200 ease-out motion-reduce:transition-none'
                  : ''
            }`}
            style={
              drag?.from === index
                ? {
                    transform: `translateY(${drag.dy}px) scale(${drag.settling ? 1 : 1.02})`,
                    transition: drag.settling ? 'transform 200ms ease-out' : 'none',
                  }
                : drag
                  ? {
                      transform: `translateY(${dragShift(drag.rows, index, drag.from, drag.to)}px)`,
                    }
                  : undefined
            }
            onTransitionEnd={event => {
              if (drag?.settling && drag.from === index && event.target === event.currentTarget)
                settle();
            }}
          >
            <Button
              ref={node => {
                if (node) grips.current.set(part.youtube_id, node);
                else grips.current.delete(part.youtube_id);
              }}
              variant="ghost"
              size="icon"
              className="cursor-grab touch-none active:cursor-grabbing"
              aria-label={`Move Part ${index + 1}, ${partName(part)}`}
              aria-describedby={reorderHint}
              onKeyDown={event => onKey(event, part, index)}
              onPointerDown={event => {
                const list = event.currentTarget.closest('ol');
                if (!list || drag) return;
                list.setPointerCapture(event.pointerId);
                setKeyed(undefined);
                setDrag({
                  from: index,
                  to: index,
                  startY: event.clientY,
                  dy: 0,
                  rows: [...list.children].map(item => {
                    const box = item.getBoundingClientRect();
                    return { top: box.top, height: box.height };
                  }),
                  settling: false,
                });
              }}
            >
              <GripVertical aria-hidden="true" />
            </Button>
            <span className={partNumber}>{landing(index) + 1}</span>
            <span className="min-w-0 flex-1 truncate">{partName(part)}</span>
          </li>
        ))}
      </ol>
      <p aria-live="polite" className="sr-only">
        {announcement}
      </p>
      <div className="flex flex-wrap gap-2">
        <Button
          disabled={row.state.phase === 'saving'}
          onClick={() => onSave(order.map(part => part.youtube_id))}
        >
          <Save aria-hidden="true" /> Save Order
        </Button>
        <Button variant="secondary" onClick={() => setOrder([...order].reverse())}>
          <ArrowUpDown aria-hidden="true" /> Reverse
        </Button>
        <Button variant="secondary" onClick={onCancel}>
          <X aria-hidden="true" /> Cancel
        </Button>
      </div>
    </section>
  );
}

/**
 * Playing and the account's place in the book, for every account: Play, Resume or Listen again, and marking the
 * book finished or not.
 */
/** @public Loaded by new-audiobooks.mjs through VM. */
export function Listening({
  book,
  onChanged,
}: {
  book: BookDetail;
  onChanged: (book: BookDetail) => void;
}) {
  const row = useRowSave('Listening');
  const state = listening(book);
  const playable = resumeSpot(book) !== null;
  const listened = book.progress?.listened ?? 0;

  const mark = (finished: boolean) =>
    void row.run(async () => {
      await saveProgress(book.id, { finished });
      onChanged(await loadBook(book.id));
    });
  return (
    <div className="space-y-2">
      {state === 'progress' && book.duration > 0 && (
        <div className="flex flex-wrap items-center gap-2">
          <p className="text-sm text-muted-foreground tabular-nums">
            {clock(listened)} of {clock(book.duration)} · {listenedPercent(book)}%
          </p>
        </div>
      )}
      <div className="flex flex-wrap gap-2">
        <PlayToggle
          book={book}
          disabled={!playable || row.state.phase === 'saving'}
          onPlay={() =>
            void row.run(async () => {
              // The book playing goes on; another starts from its latest saved place.
              if (!(await resumeBook(book.id))) throw new Error('Nothing of it can play yet.');
            })
          }
        />
        {canDownloadFile(book) ? (
          <Button asChild>
            <a download href={fileUrl(book.id)}>
              <Download aria-hidden="true" /> Download File
            </a>
          </Button>
        ) : (
          <Button disabled>
            <Download aria-hidden="true" /> Download File
          </Button>
        )}
        {state === 'finished' ? (
          <Button
            variant="secondary"
            disabled={row.state.phase === 'saving'}
            onClick={() => mark(false)}
          >
            <CircleDashed aria-hidden="true" /> Mark Unfinished
          </Button>
        ) : (
          <Button
            variant="secondary"
            disabled={row.state.phase === 'saving'}
            onClick={() => mark(true)}
          >
            <CircleCheck aria-hidden="true" /> Mark Finished
          </Button>
        )}
      </div>
      {!playable && (
        <p className="text-sm text-muted-foreground">It can play once a part is downloaded.</p>
      )}
      <RowMessage row={row} />
    </div>
  );
}

function RowMessage({ row }: { row: RowSave }) {
  if (row.state.phase === 'error')
    return (
      <p role="alert" className="text-sm text-destructive">
        {row.state.message}
      </p>
    );
  if (row.state.phase === 'saved' && row.state.message)
    return (
      <p role="status" className="text-sm text-muted-foreground">
        {row.state.message}
      </p>
    );
  return null;
}

/** Looks up video links and appends them to a book made of a list of videos. */
function AddVideos({ book, onDone }: { book: BookDetail; onDone: (book: BookDetail) => void }) {
  const {
    links,
    setLinks,
    look,
    proposal: found,
    row,
  } = useLookup('Add Videos', proposal => {
    if (proposal.source_kind === 'playlist')
      throw new Error('Paste links of videos; a playlist becomes a book of its own.');
  });
  const known = new Set(book.parts.map(part => part.youtube_id));
  const fresh = found?.parts.filter(part => !known.has(part.youtube_id)) ?? [];
  return (
    <section className="space-y-2 rounded-md border p-3">
      <form
        className="space-y-2"
        onSubmit={event => {
          event.preventDefault();
          void look();
        }}
      >
        <label htmlFor={`append-${book.id}`} className="text-sm font-medium">
          Video Links
        </label>
        <p id={`append-hint-${book.id}`} className="text-sm text-muted-foreground">
          Enter one link per line in reading order.
        </p>
        <Textarea
          aria-describedby={`append-hint-${book.id}`}
          id={`append-${book.id}`}
          rows={3}
          value={links}
          onChange={event => setLinks(event.target.value)}
        />
        <Button
          type="submit"
          variant="secondary"
          disabled={!links.trim() || row.state.phase === 'saving'}
        >
          <Search aria-hidden="true" /> Look Up
        </Button>
      </form>
      {found && (
        <div className="space-y-2">
          <p className="text-sm text-muted-foreground">
            {fresh.length === 0
              ? 'The book has all of these videos already.'
              : fresh.length === 1
                ? `1 new video becomes part ${book.part_count + 1}.`
                : `${fresh.length} new videos become parts ${book.part_count + 1}–${book.part_count + fresh.length}.`}
          </p>
          {fresh.length > 0 && (
            <Button
              variant="secondary"
              disabled={row.state.phase === 'saving'}
              onClick={() =>
                void row.run(async () => {
                  onDone(await appendParts(book.id, fresh));
                  setLinks('');
                }, 'Added; their download is queued')
              }
            >
              <ListPlus aria-hidden="true" /> Add Videos
            </Button>
          )}
        </div>
      )}
      <RowMessage row={row} />
    </section>
  );
}

function EditDetails({ book, onSaved }: { book: BookDetail; onSaved: (book: BookDetail) => void }) {
  const [draft, setDraft] = useState(() => draftOf(book));
  const row = useRowSave('Details');
  const parts = book.parts.map(({ youtube_id, title }) => ({ youtube_id, title }));
  return (
    <form
      className="space-y-4 rounded-md border p-3"
      aria-label="Edit Details"
      onSubmit={event => {
        event.preventDefault();
        void row.run(async () => onSaved(await updateBook(book.id, detailsOf(draft))), 'Saved');
      }}
    >
      <p className="text-sm text-muted-foreground">From YouTube: “{book.youtube_title}”</p>
      <DetailsForm id={`book-${book.id}`} draft={draft} onChange={setDraft} />
      <FolderPreview source={book.source_kind} draft={draft} parts={parts} />
      <Button type="submit" disabled={row.state.phase === 'saving'}>
        <Save aria-hidden="true" /> Save
      </Button>
      <RowMessage row={row} />
    </form>
  );
}

/**
 * "Download again". With recordings on disk it replaces them, so it is destructive and confirmed; a book with
 * nothing downloaded yet just starts over.
 */
/** @public Loaded by new-audiobooks.mjs through VM. */
export function DownloadAgain({
  book,
  busy,
  confirm,
  run,
}: {
  book: BookSummary;
  busy: boolean;
  confirm: (options: Confirmation) => Promise<boolean>;
  run: () => Promise<unknown>;
}) {
  return book.ready_parts > 0 ? (
    <Button
      variant="destructive"
      disabled={busy}
      onClick={async () => {
        if (
          !(await confirm({
            title: `Download “${book.title}” Again?`,
            description:
              'Every part is downloaded anew, and each fresh copy replaces the recording on disk. Parts stay playable until their copy arrives.',
            actionLabel: 'Download Again',
            variant: 'destructive',
            icon: Download,
          }))
        )
          return;
        await run();
      }}
    >
      <Download aria-hidden="true" /> Download Again
    </Button>
  ) : (
    <Button variant="secondary" disabled={busy} onClick={() => void run()}>
      <Download aria-hidden="true" /> Download Again
    </Button>
  );
}

/** One book: its details and parts for everyone; changes for administrators. */
export function BookSheet({
  summary,
  admin,
  onClose,
  onChanged,
}: {
  summary: BookSummary;
  admin: boolean;
  onClose: () => void;
  /** The book changed or is gone; the library reloads. */
  onChanged: () => void;
}) {
  const [book, setBook] = useState<BookDetail>();
  const [error, setError] = useState('');
  const [editing, setEditing] = useState(summary.needs_details && admin);
  const [reordering, setReordering] = useState(false);
  const [adding, setAdding] = useState(false);
  const actions = useRowSave('Book');
  const order = useRowSave('Part Order');
  const removal = useRowSave('Part');
  const { confirm, dialog } = useConfirm();
  // Saved progress reads the book again, so its place and Play or Resume stay current.
  const listened = useAudiobookPlayer(state => state.saved);
  // With the player bar showing, the panel is not modal: the bar stays usable beside it, and the panel ends above it.
  const player = useAudiobookPlayer(state => state.book !== null);
  useEffect(() => {
    const controller = new AbortController();
    loadBook(summary.id, controller.signal)
      .then(value => !controller.signal.aborted && setBook(value))
      .catch(caught => !controller.signal.aborted && setError(settingsError(caught)));
    return () => controller.abort();
    // A book that is still downloading is read again with each library refresh.
  }, [summary.id, summary.updated_at, summary.status, summary.ready_parts, listened]);
  const changed = (next: BookDetail) => {
    setBook(next);
    onChanged();
  };
  const shown = book ?? summary;
  const url = sourceUrl(shown);
  const status = statusView(shown);
  const redownload = () =>
    actions.run(async () => {
      await downloadAgain(summary.id);
      onChanged();
    }, 'Download queued');
  const remove = (part: Part) =>
    removal.run(async () => {
      changed(await removePart(summary.id, part.youtube_id));
      // An open order editor lists the part still.
      setReordering(false);
    }, 'Part removed');
  const saveOrder = (ids: string[], part_order?: PartOrder) =>
    void order.run(async () => {
      changed(await orderBook(summary.id, ids, part_order));
      setReordering(false);
    }, 'Order saved');
  return (
    <Sheet open modal={!player} onOpenChange={open => !open && onClose()}>
      {player && <div aria-hidden="true" className="fixed inset-0 z-40 bg-black/50" />}
      <SheetContent
        side="right"
        className="w-full overflow-y-auto sm:max-w-2xl"
        style={
          player ? { bottom: 'var(--audiobook-player-height, 0px)', height: 'auto' } : undefined
        }
        onInteractOutside={event => {
          const target = event.target as Element | null;
          if (target?.closest?.('[data-audiobook-player]')) event.preventDefault();
        }}
      >
        {dialog}
        <SheetHeader>
          <SheetTitle>{shown.title}</SheetTitle>
          <SheetDescription>
            {shown.author || 'Unknown Author'}
            {shown.narrator && ` · read by ${shown.narrator}`}
          </SheetDescription>
        </SheetHeader>
        <div className="space-y-6 px-4 pb-6">
          <div className="flex flex-wrap gap-4">
            <Cover book={shown} className="size-40" />
            <dl className="grid grid-cols-[auto_1fr] content-start gap-x-3 gap-y-1 text-sm">
              <dt className="text-muted-foreground">Status</dt>
              <dd>
                <StatusBadge book={shown} />
              </dd>
              <dt className="text-muted-foreground">Length</dt>
              <dd>
                {duration(shown.duration)}
                {shown.part_count > 1 && ` · ${countOf(shown.part_count, 'part', 'parts')}`}
              </dd>
              {shown.series && (
                <>
                  <dt className="text-muted-foreground">Series</dt>
                  <dd>
                    {shown.series}
                    {shown.volume && ` ${shown.volume}`}
                  </dd>
                </>
              )}
              {shown.year !== null && (
                <>
                  <dt className="text-muted-foreground">Year</dt>
                  <dd>{shown.year}</dd>
                </>
              )}
              <dt className="text-muted-foreground">Source</dt>
              <dd>
                {url ? (
                  <a
                    href={url}
                    target="_blank"
                    rel="noreferrer"
                    className="inline-flex items-center gap-1 underline-offset-4 hover:underline"
                  >
                    {sourceLabel(shown)}
                    {shown.channel_name && ` · ${shown.channel_name}`}
                    <ExternalLink className="size-3" aria-hidden="true" />
                    <span className="sr-only">(opens YouTube)</span>
                  </a>
                ) : (
                  sourceLabel(shown)
                )}
              </dd>
              <dt className="text-muted-foreground">Added</dt>
              <dd>
                <time dateTime={shown.created_at}>{shown.created_at.slice(0, 10)}</time>
              </dd>
              {book && (
                <>
                  <dt className="text-muted-foreground">
                    {book.folder === book.library_folder ? 'Folder' : 'Library Destination'}
                  </dt>
                  <dd className="break-all">
                    <code className="text-xs">{book.library_folder}</code>
                  </dd>
                </>
              )}
            </dl>
          </div>
          {status.ready && (
            <div className="flex items-center gap-2 text-xs">
              <ProgressPie
                value={(status.ready.done / Math.max(1, status.ready.total)) * 100}
                aria-label="Downloaded"
              />
              <span>Downloaded</span>
            </div>
          )}
          {shown.needs_details && (
            <p role="alert" className="text-sm">
              The author could not be read from “{shown.youtube_title}”. Add one so Audiobookshelf
              files the book correctly; until then it stays out of the library.
            </p>
          )}
          {shown.unfinished && !shown.needs_details && (
            <p className="text-sm text-muted-foreground">
              Not in the library yet: the book moves in once every part is downloaded.
            </p>
          )}
          {shown.status === 'error' && shown.error && (
            <p role="alert" className="text-sm text-destructive">
              {shown.error}
            </p>
          )}
          {error && (
            <p role="alert" className="text-sm text-destructive">
              {error}
            </p>
          )}
          {book && <Listening book={book} onChanged={changed} />}
          {admin && book && (
            <div className="flex flex-wrap gap-2">
              <Button
                variant="secondary"
                onClick={() => setEditing(!editing)}
                aria-expanded={editing}
              >
                <Pencil aria-hidden="true" /> Edit Details
              </Button>
            </div>
          )}
          {admin && book && editing && <EditDetails book={book} onSaved={changed} />}
          {admin && book && book.source_kind !== 'video' && (
            <div className="space-y-3 rounded-md border p-3">
              {book.source_kind === 'playlist' && (
                <div className="flex items-center justify-between gap-3">
                  <label htmlFor={`follow-${book.id}`}>
                    <span className="block font-medium">Add New Videos from the Playlist</span>
                    <span className="text-sm text-muted-foreground">
                      They become new parts at the end of the book.
                    </span>
                  </label>
                  <Switch
                    id={`follow-${book.id}`}
                    checked={book.follow}
                    disabled={actions.state.phase === 'saving'}
                    onCheckedChange={follow =>
                      void actions.run(async () => changed(await updateBook(book.id, { follow })))
                    }
                  />
                </div>
              )}
              <div className="flex flex-wrap items-center justify-between gap-3">
                <label htmlFor={`order-${book.id}`} className="font-medium">
                  Part Order
                </label>
                <div className="flex flex-wrap gap-2">
                  <NativeSelect
                    id={`order-${book.id}`}
                    aria-describedby={
                      book.source_kind === 'playlist' ? `order-help-${book.id}` : undefined
                    }
                    value={reordering ? 'manual' : orderKind(book.parts)}
                    disabled={order.state.phase === 'saving' || book.parts.length < 2}
                    onChange={event => {
                      const kind = event.target.value as OrderKind;
                      if (kind === 'manual') return setReordering(true);
                      setReordering(false);
                      // A playlist book's new videos follow the chosen direction too.
                      saveOrder(
                        presetOrder(book.parts, kind),
                        book.source_kind === 'playlist' ? kind : undefined,
                      );
                    }}
                  >
                    <option value="playlist">
                      {book.source_kind === 'playlist' ? 'As in the Playlist' : 'As Pasted'}
                    </option>
                    <option value="reversed">Reversed</option>
                    <option value="manual">Manual Order</option>
                  </NativeSelect>
                  <Button
                    variant="secondary"
                    disabled={reordering || book.parts.length < 2}
                    onClick={() => setReordering(true)}
                  >
                    <ArrowUpDown aria-hidden="true" /> Change Order
                  </Button>
                </div>
              </div>
              {book.source_kind === 'playlist' && (
                <p id={`order-help-${book.id}`} className="text-sm text-muted-foreground">
                  Use Reversed if the playlist lists the newest videos first.
                </p>
              )}
              {reordering && (
                <Reorder
                  parts={book.parts}
                  row={order}
                  onSave={ids => saveOrder(ids)}
                  onCancel={() => setReordering(false)}
                />
              )}
              <RowMessage row={order} />
            </div>
          )}
          <section className="space-y-2">
            <h3 className="font-semibold">Parts ({shown.part_count})</h3>
            {book ? (
              <Parts
                parts={book.parts}
                remove={
                  admin
                    ? { busy: removal.state.phase === 'saving', confirm, run: remove }
                    : undefined
                }
              />
            ) : (
              !error && (
                <p role="status" className="text-sm text-muted-foreground">
                  Loading parts…
                </p>
              )
            )}
            <RowMessage row={removal} />
          </section>
          {admin && book?.source_kind === 'list' && (
            <>
              <Button variant="secondary" onClick={() => setAdding(!adding)} aria-expanded={adding}>
                <ListPlus aria-hidden="true" /> Add Videos
              </Button>
              {adding && <AddVideos book={book} onDone={changed} />}
            </>
          )}
          {admin && book && (
            <div className="space-y-2 border-t pt-4">
              <div className="flex flex-wrap gap-2">
                <DownloadAgain
                  book={book}
                  busy={actions.state.phase === 'saving'}
                  confirm={confirm}
                  run={redownload}
                />
                <Button
                  variant="destructive"
                  disabled={actions.state.phase === 'saving'}
                  onClick={async () => {
                    if (
                      !(await confirm({
                        title: `Delete “${book.title}”?`,
                        description:
                          'Its folder and audio files are deleted, and everyone’s listening progress with them.',
                        actionLabel: 'Delete',
                        variant: 'destructive',
                        icon: Trash2,
                      }))
                    )
                      return;
                    if (await actions.run(() => deleteBook(book.id))) {
                      onChanged();
                      onClose();
                    }
                  }}
                >
                  <Trash2 aria-hidden="true" /> Delete
                </Button>
              </div>
              <RowMessage row={actions} />
            </div>
          )}
        </div>
      </SheetContent>
    </Sheet>
  );
}
