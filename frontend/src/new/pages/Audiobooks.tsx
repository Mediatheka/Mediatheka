import { CircleCheck, ListVideo, Plus, RotateCcw, Search } from 'lucide-react';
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
  loadAudiobooksFeature,
  shownBooks,
  statusView,
  useAudiobooksFeature,
  type BookSummary,
  type Filter,
  type Sort,
} from '../lib/audiobooks';
import NewRoutes from '../routes';
import { Badge } from '../ui/badge';
import { Button } from '../ui/button';
import { Input } from '../ui/input';
import { NativeSelect } from '../ui/native-select';
import { Progress } from '../ui/progress';
import { ToggleGroup, ToggleGroupItem } from '../ui/toggle-group';
import { countOf } from '../lib/plural';

/** @public Rendered by new-audiobooks.mjs. */
export function BookCard({ book, onOpen }: { book: BookSummary; onOpen: () => void }) {
  const state = listening(book);
  const status = statusView(book);
  const left = book.progress ? Math.max(0, book.duration - book.progress.listened) : book.duration;
  return (
    <button
      type="button"
      onClick={onOpen}
      className="group w-full space-y-2 rounded-lg p-1 text-left focus-visible:outline-2 focus-visible:outline-ring"
    >
      <div className="relative">
        <Cover book={book} className="aspect-square w-full" />
        <span className="absolute top-2 left-2 flex flex-wrap gap-1">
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
      </div>
      <div>
        <p className="line-clamp-2 font-medium group-hover:underline">{book.title}</p>
        <p className="line-clamp-1 text-sm text-muted-foreground">
          {book.author || 'Unknown author'}
          {book.narrator && ` · read by ${book.narrator}`}
        </p>
        {book.series && (
          <p className="line-clamp-1 text-sm text-muted-foreground">
            {book.series}
            {book.volume && ` ${book.volume}`}
          </p>
        )}
        <p className="text-sm text-muted-foreground">
          {state === 'progress' ? `${duration(left)} left` : duration(book.duration)}
          {book.language && ` · ${book.language.toUpperCase()}`}
        </p>
      </div>
      {state === 'progress' && book.duration > 0 && (
        <Progress
          value={(100 * (book.progress?.listened ?? 0)) / book.duration}
          aria-label="Listened"
        />
      )}
      {status.ready && (
        <Progress
          value={(100 * status.ready.done) / Math.max(1, status.ready.total)}
          aria-label="Downloaded"
        />
      )}
    </button>
  );
}

const bookGrid = 'grid grid-cols-2 gap-4 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-6';

/** @public Rendered by new-audiobooks.mjs. */
export function LibraryGrid({
  books,
  onOpen,
}: {
  books: BookSummary[];
  onOpen: (book: BookSummary) => void;
}) {
  return (
    <ul className={bookGrid}>
      {books.map(book => (
        <li key={book.id}>
          <BookCard book={book} onOpen={() => onOpen(book)} />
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
        <ul className={bookGrid}>
          {books.map(book => (
            <li key={book.id} className="relative">
              <BookCard book={book} onOpen={() => onOpen(book)} />
              {/* Over the cover art; beside the card's own button, since buttons cannot nest. */}
              <div className="pointer-events-none absolute inset-x-1 top-1 flex aspect-square items-center justify-center [&>*]:pointer-events-auto">
                <PlayToggle book={book} round onPlay={() => onResume(book)} />
              </div>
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
      <h1 className="text-xl font-semibold">Audiobooks</h1>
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
      <h1 className="text-xl font-semibold">Audiobooks</h1>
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

export default function Audiobooks() {
  const admin = Boolean(useIsAdmin());
  const enabled = useAudiobooksFeature(state => state.enabled);
  const featureError = useAudiobooksFeature(state => state.error);
  const listened = useAudiobookPlayer(state => state.saved);
  const { library, continuing, error, reload } = useLibrary(enabled, listened);
  // The open book is in the address, so the player bar can link back to it.
  const [params, setParams] = useSearchParams();
  const openId = Number(params.get('book')) || undefined;
  const setOpenId = (id: number | undefined) =>
    setParams(id ? { book: String(id) } : {}, { replace: true });
  // Links handed over in the address (the extension's "Add audiobook") open the add sheet, looked up.
  const handedLinks = admin ? (params.get('add') ?? '') : '';
  const [playError, setPlayError] = useState('');
  const resume = (book: BookSummary) => {
    setPlayError('');
    resumeBook(book.id)
      .then(started => started || setPlayError(`Nothing of “${book.title}” can play yet.`))
      .catch(caught => setPlayError(settingsError(caught)));
  };
  const [filter, setFilter] = useState<Filter>('all');
  const [sort, setSort] = useState<Sort>('recent');
  const [query, setQuery] = useState('');
  const [adding, setAdding] = useState(false);
  if (enabled === false) return <TurnedOff admin={admin} />;
  if (enabled !== true) return <FeatureUnknown error={featureError} />;
  const books = library?.books ?? [];
  const shown = shownBooks(books, { filter, sort, query });
  const open = books.find(book => book.id === openId);
  const total = books.reduce((sum, book) => sum + book.duration, 0);
  return (
    <div className="space-y-6">
      <title>YouTube Archivar | Audiobooks</title>
      <header className="flex flex-wrap items-center gap-2">
        <h1 className="text-xl font-semibold">Audiobooks</h1>
        {library && (
          <span className="text-sm text-muted-foreground">
            {countOf(books.length, 'book', 'books')} · {duration(total)}
          </span>
        )}
        {admin && (
          <div className="ml-auto">
            <Button onClick={() => setAdding(true)}>
              <Plus aria-hidden="true" /> Add audiobook
            </Button>
          </div>
        )}
      </header>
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
      {library && (
        <ContinueListening
          books={continuing}
          onOpen={book => setOpenId(book.id)}
          onResume={resume}
        />
      )}
      {library && (
        <section className="space-y-4" aria-labelledby="audiobook-library">
          {/* Laid out as the Videos page's Library: heading, then filters on the left and sort on the right. */}
          <h2 id="audiobook-library" className="text-xl font-semibold">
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
            <div className="ml-auto flex w-full items-center gap-2 sm:w-auto">
              <NativeSelect
                aria-label="Sort by"
                className="pointer-coarse:min-h-11"
                value={sort}
                onChange={event => setSort(event.target.value as Sort)}
              >
                <option value="recent">Recently added</option>
                <option value="title">Title</option>
                <option value="author">Author</option>
                <option value="length">Length</option>
              </NativeSelect>
              <div className="relative min-w-0 flex-1 sm:flex-none">
                <Search
                  className="pointer-events-none absolute top-1/2 left-2 size-4 -translate-y-1/2 text-muted-foreground"
                  aria-hidden="true"
                />
                <Input
                  className="w-full pl-8 pointer-coarse:min-h-11 sm:w-60"
                  type="search"
                  aria-label="Search audiobooks"
                  placeholder="Title, author, narrator, series"
                  value={query}
                  onChange={event => setQuery(event.target.value)}
                />
              </div>
            </div>
          </fieldset>
          {books.length === 0 ? (
            <p className="text-sm text-muted-foreground">
              No audiobooks yet.{admin && ' Add one from a YouTube video or playlist.'}
            </p>
          ) : shown.length === 0 ? (
            <p className="text-sm text-muted-foreground">No audiobooks match.</p>
          ) : (
            <LibraryGrid books={shown} onOpen={book => setOpenId(book.id)} />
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
