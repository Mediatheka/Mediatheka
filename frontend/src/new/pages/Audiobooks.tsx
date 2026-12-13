import { BookRows } from '../components/BookRows';
import type { ViewStylesType } from '../../configuration/constants/ViewStyle';
import { usePageSort, bookSorts } from '../lib/pageSort';
import { ContentHeading } from '../components/ContentHeading';
import { CircleCheck, ListVideo, Plus, RotateCcw } from 'lucide-react';
import { useState, type ReactNode } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import useIsAdmin from '../../functions/useIsAdmin';
import { AddSheet } from '../components/AudiobookAdd';
import { useLibrary } from '../lib/useLibrary';
import { resumeBook, useAudiobookPlayer } from '../lib/audiobookPlayer';
import { settingsError } from '../lib/settings';
import { BookSheet, Cover, PlayToggle, StatusBadge } from '../components/AudiobookSheet';
import {
  duration,
  listening,
  listenedPercent,
  loadAudiobooksFeature,
  shownBooks,
  statusView,
  useAudiobooksFeature,
  type BookSummary,
  type Filter,
} from '../lib/audiobooks';
import NewRoutes from '../routes';
import { Badge } from '../ui/badge';
import { Button } from '../ui/button';
import { SortControl, ViewSwitcher } from '../components/CollectionToolbar';
import { TooltipProvider } from '../ui/tooltip';
import { CollectionSearch } from '../components/CollectionSearch';
import { CollectionItem } from '../components/Collection';
import { collectionGrid } from '../components/collectionLayout';
import { ProgressPie } from '../components/ProgressPie';
import { ToggleGroup, ToggleGroupItem } from '../ui/toggle-group';
import { countOf } from '../lib/plural';

/** @public Rendered by new-audiobooks.mjs. */
export function BookCard({
  book,
  revealOnHover = false,
  onOpen,
  onResume,
}: {
  book: BookSummary;
  revealOnHover?: boolean;
  onOpen: () => void;
  onResume: (book: BookSummary) => void;
}) {
  const state = listening(book);
  const status = statusView(book);
  const percent = state === 'progress' && book.duration > 0 ? listenedPercent(book) : undefined;
  const left = book.progress ? Math.max(0, book.duration - book.progress.listened) : book.duration;
  return (
    <div className="group/book relative h-full [&>[data-slot=card]]:h-full">
      <CollectionItem
        media={
          <div className="relative aspect-video overflow-hidden rounded-sm">
            <Cover book={book} className="size-full" />
            <span className="absolute inset-x-2 top-2 flex items-start justify-between gap-1">
              <span className="flex min-w-0 flex-wrap gap-1 [&>[data-slot=badge]]:max-w-full [&>[data-slot=badge]]:whitespace-normal">
                {status.label !== 'Ready' && <StatusBadge book={book} />}
                {state === 'finished' && (
                  <Badge variant="secondary">
                    <CircleCheck aria-hidden="true" /> Finished
                  </Badge>
                )}
                {book.part_count > 1 && (
                  <Badge variant="secondary">
                    <ListVideo aria-hidden="true" /> {countOf(book.part_count, 'part', 'parts')}
                  </Badge>
                )}
              </span>
              {book.language && <Badge variant="secondary">{book.language.toUpperCase()}</Badge>}
            </span>
            {book.ready_parts > 0 && (
              <div
                className={
                  'pointer-events-none absolute inset-0 z-10 grid place-items-center [&>*]:pointer-events-auto ' +
                  (revealOnHover
                    ? 'motion-safe:transition-opacity [@media(hover:hover)]:opacity-0 group-hover/book:opacity-100 group-has-[:focus-visible]/book:opacity-100'
                    : '')
                }
              >
                <PlayToggle book={book} round onPlay={() => onResume(book)} />
              </div>
            )}
          </div>
        }
        title={
          <button
            type="button"
            title={book.title}
            onClick={onOpen}
            className="block max-w-full truncate after:absolute after:inset-0 after:rounded-xl hover:underline focus-visible:outline-none focus-visible:after:inset-ring-2 focus-visible:after:inset-ring-ring"
          >
            {book.title}
          </button>
        }
        metadata={
          <span className="truncate">
            {book.author || 'Unknown author'}
            {book.narrator && ` · read by ${book.narrator}`}
            {book.series && ` · ${book.series}${book.volume ? ' ' + book.volume : ''}`}
          </span>
        }
      >
        <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground tabular-nums">
          {percent !== undefined && <ProgressPie value={percent} aria-label="Listened" />}
          <span>{state === 'progress' ? `${duration(left)} left` : duration(book.duration)}</span>
        </div>
        {status.ready && (
          <div className="flex flex-wrap items-center gap-2 text-xs">
            <ProgressPie
              value={(100 * status.ready.done) / Math.max(1, status.ready.total)}
              aria-label="Downloaded"
            />
            <span>Downloaded</span>
          </div>
        )}
      </CollectionItem>
    </div>
  );
}

/** @public Rendered by new-audiobooks.mjs. */
export function LibraryGrid({
  books,
  onResume,
  onOpen,
}: {
  books: BookSummary[];
  onOpen: (book: BookSummary) => void;
  onResume: (book: BookSummary) => void;
}) {
  return (
    <ul className={collectionGrid}>
      {books.map(book => (
        <li key={book.id}>
          <BookCard revealOnHover book={book} onResume={onResume} onOpen={() => onOpen(book)} />
        </li>
      ))}
    </ul>
  );
}

/**
 * Books the account is listening to, the most recent first: open one, or resume it right away.
 * @public Rendered by new-audiobooks.mjs.
 */
export function ContinueListening({
  books,
  onOpen,
  onResume,
  more,
  failure,
}: {
  books: BookSummary[];
  onOpen: (book: BookSummary) => void;
  onResume: (book: BookSummary) => void;
  /** A last card in the row, such as a link to every audiobook. */
  more?: ReactNode;
  /** A failed load, shown under the heading: with books from before, or alone. */
  failure?: ReactNode;
}) {
  if (books.length === 0 && !failure) return null;
  return (
    <section className="space-y-3" aria-labelledby="audiobooks-continue">
      <h2 id="audiobooks-continue" className="text-xl font-semibold">
        Continue listening
      </h2>
      {failure}
      {books.length > 0 && (
        <ul className={collectionGrid}>
          {books.map(book => (
            <li key={book.id}>
              <BookCard book={book} onResume={onResume} onOpen={() => onOpen(book)} />
            </li>
          ))}
          {more && <li>{more}</li>}
        </ul>
      )}
    </section>
  );
}

/** The feature check has not answered yet, or failed. */
function FeatureUnknown({ error }: { error: string }) {
  return (
    <div className="space-y-2">
      <title>YouTube Archivar | Audiobooks</title>
      <ContentHeading title="Audiobooks" />
      {error ? (
        <p role="alert" className="text-sm text-destructive">
          Could not check whether audiobooks are turned on: {error}{' '}
          <Button variant="secondary" onClick={() => void loadAudiobooksFeature()}>
            <RotateCcw aria-hidden="true" /> Retry
          </Button>
        </p>
      ) : (
        <p role="status" className="text-sm text-muted-foreground">
          Checking whether audiobooks are turned on…
        </p>
      )}
    </div>
  );
}

function TurnedOff({ admin }: { admin: boolean }) {
  return (
    <div className="space-y-2">
      <title>YouTube Archivar | Audiobooks</title>
      <ContentHeading title="Audiobooks" />
      <p>
        Audiobooks are turned off.
        {admin && (
          <>
            {' '}
            Turn them on in <Link to={NewRoutes.SettingsTopic('system')}>Settings → System</Link>.
          </>
        )}
      </p>
    </div>
  );
}

export default function Audiobooks({ preview }: { preview?: { limit: number } } = {}) {
  const admin = Boolean(useIsAdmin());
  const enabled = useAudiobooksFeature(state => state.enabled);
  const featureError = useAudiobooksFeature(state => state.error);
  const listened = useAudiobookPlayer(state => state.saved);
  const { library, continuing, error, reload } = useLibrary(enabled, listened);
  // The open book is in the address, so the player bar can link back to it.
  const [params, setParams] = useSearchParams();
  const openId = preview ? undefined : Number(params.get('book')) || undefined;
  const setOpenId = (id: number | undefined) =>
    setParams(
      previous => {
        const next = new URLSearchParams(previous);
        next.delete('add');
        if (id) next.set('book', String(id));
        else next.delete('book');
        return next;
      },
      { replace: true },
    );
  // Links handed over in the address (the extension's "Add audiobook") open the add sheet, looked up.
  const handedLinks = admin && !preview ? (params.get('add') ?? '') : '';
  const [playError, setPlayError] = useState('');
  const resume = (book: BookSummary) => {
    setPlayError('');
    resumeBook(book.id)
      .then(started => started || setPlayError(`Nothing of “${book.title}” can play yet.`))
      .catch(caught => setPlayError(settingsError(caught)));
  };
  const [filter, setFilter] = useState<Filter>('all');
  const sorting = usePageSort(bookSorts);
  const [view, setView] = useState<ViewStylesType>('grid');
  const [adding, setAdding] = useState(false);
  if (enabled === false) return <TurnedOff admin={admin} />;
  if (enabled !== true) return <FeatureUnknown error={featureError} />;
  const books = library?.books ?? [];
  const shown = shownBooks(books, { filter, sort: sorting.by, query: '' });
  if (sorting.order !== sorting.defaultOrder) shown.reverse();
  const open = books.find(book => book.id === openId);
  return (
    <div className="space-y-4">
      {!preview && <title>YouTube Archivar | Audiobooks</title>}
      <ContentHeading title="Audiobooks" count={library ? shown.length : undefined}>
        {admin && (
          <Button onClick={() => setAdding(true)}>
            <Plus aria-hidden="true" /> Add audiobook
          </Button>
        )}
      </ContentHeading>
      {library && !library.available && (
        <p role="alert" className="text-sm text-destructive">
          The audiobooks folder cannot be used{library.reason && `: ${library.reason}`}. Books can
          be browsed but not changed.
        </p>
      )}
      {error && (
        <p role="alert" className="text-sm text-destructive">
          {error}{' '}
          <Button variant="secondary" onClick={reload}>
            <RotateCcw aria-hidden="true" /> Retry
          </Button>
        </p>
      )}
      {!library && !error && (
        <p role="status" className="text-sm text-muted-foreground">
          Loading audiobooks…
        </p>
      )}
      {playError && (
        <p role="alert" className="text-sm text-destructive">
          {playError}
        </p>
      )}
      {library && !preview && (
        <ContinueListening
          books={continuing}
          onOpen={book => setOpenId(book.id)}
          onResume={resume}
        />
      )}
      {library && (
        <section className="space-y-4" aria-labelledby="audiobook-library">
          {/* Laid out as the Videos page's Library: heading, then filters on the left and sort on the right. */}
          <h2
            id="audiobook-library"
            className={!preview && continuing.length ? 'text-xl font-semibold' : 'sr-only'}
          >
            Library
          </h2>
          <fieldset
            aria-label="Filter, sort and search"
            className="flex flex-wrap items-center gap-x-4 gap-y-2 text-sm"
          >
            <ToggleGroup
              type="single"
              aria-label="Show"
              value={filter}
              onValueChange={value => value && setFilter(value as Filter)}
            >
              <ToggleGroupItem value="all">All</ToggleGroupItem>
              <ToggleGroupItem value="new">Not started</ToggleGroupItem>
              <ToggleGroupItem value="progress">In progress</ToggleGroupItem>
              <ToggleGroupItem value="finished">Finished</ToggleGroupItem>
            </ToggleGroup>
            <div className="ml-auto flex flex-wrap items-center justify-end gap-2">
              <SortControl {...sorting} />
              <TooltipProvider>
                <ViewSwitcher value={view} onChange={setView} />
              </TooltipProvider>
              <CollectionSearch scope={{ kind: 'books', books }} />
            </div>
          </fieldset>
          {books.length === 0 ? (
            <p className="text-sm text-muted-foreground">
              No audiobooks yet.{admin && ' Add one from a YouTube video or playlist.'}
            </p>
          ) : shown.length === 0 ? (
            <p className="text-sm text-muted-foreground">No audiobooks match.</p>
          ) : view !== 'grid' ? (
            <BookRows
              key={sorting.by + sorting.order}
              view={view}
              books={shown}
              onOpen={book => setOpenId(book.id)}
              onResume={resume}
            />
          ) : (
            <LibraryGrid
              onResume={resume}
              books={preview ? shown.slice(0, preview.limit) : shown}
              onOpen={book => setOpenId(book.id)}
            />
          )}
        </section>
      )}
      {open && (
        <BookSheet
          key={open.id}
          summary={open}
          admin={admin}
          onClose={() => setOpenId(undefined)}
          onChanged={reload}
        />
      )}
      {(adding || handedLinks.trim() !== '') && (
        <AddSheet
          initialLinks={adding ? '' : handedLinks}
          onClose={() => {
            setAdding(false);
            if (handedLinks) setParams({}, { replace: true });
          }}
          onCreated={book => {
            setAdding(false);
            reload();
            setOpenId(book.id);
          }}
        />
      )}
    </div>
  );
}
