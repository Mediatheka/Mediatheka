import { BookRows } from '../components/BookRows';
import { useState } from 'react';
import { ArrowLeft } from 'lucide-react';
import { Link, useLoaderData } from 'react-router-dom';
import type { ViewStylesType } from '../../configuration/constants/ViewStyle';
import { CollectionSearch } from '../components/CollectionSearch';
import { ViewSwitcher } from '../components/CollectionToolbar';
import { TooltipProvider } from '../ui/tooltip';
import { listening, loadLibrary } from '../lib/audiobooks';
import { NativeSelect } from '../ui/native-select';
import { BookCard, ContinueListening } from './Audiobooks';

async function samples() {
  return (await loadLibrary()).books;
}

// eslint-disable-next-line react-refresh/only-export-components
export const loader = samples;
const noop = () => {};

export function Component() {
  const books = useLoaderData<typeof samples>();
  const [index, setIndex] = useState(() =>
    Math.max(
      0,
      books.findIndex(item => listening(item) === 'progress' && item.duration > 0),
    ),
  );
  const book = books[index];
  const [view, setView] = useState<ViewStylesType>('grid');
  const ordered = [...books.slice(index), ...books.slice(0, index)];
  return (
    <div className="space-y-7 pb-10">
      <title>Audiobook components | YouTube Archivar</title>
      <header className="space-y-2">
        <Link
          to="/dummy/"
          className="inline-flex items-center gap-2 text-sm text-primary hover:underline"
        >
          <ArrowLeft className="size-4" aria-hidden="true" /> Library components
        </Link>
        <h1 className="text-2xl font-semibold">Audiobook components</h1>
        <p className="text-sm text-muted-foreground">
          Compare grid, list and table layouts. Playback is disabled in this preview.
        </p>
      </header>
      {book ? (
        <>
          <label className="block max-w-sm space-y-2 text-sm font-medium [&_[data-slot=native-select-wrapper]]:w-full">
            Audiobook
            <NativeSelect value={index} onChange={event => setIndex(Number(event.target.value))}>
              {books.map((item, i) => (
                <option key={item.id} value={i}>
                  {item.title}
                </option>
              ))}
            </NativeSelect>
          </label>
          <div className="flex items-center justify-between gap-2 border-t pt-4">
            <h2 className="text-xl font-semibold">Library</h2>
            <div className="flex items-center gap-2">
              <TooltipProvider>
                <ViewSwitcher value={view} onChange={setView} />
              </TooltipProvider>
              <CollectionSearch scope={{ kind: 'books', books }} />
            </div>
          </div>
          {view !== 'grid' ? (
            <div inert>
              <BookRows books={ordered} view={view} onOpen={noop} onResume={noop} />
            </div>
          ) : (
            <div inert className="grid max-w-2xl items-start gap-6 border-t pt-5 sm:grid-cols-2">
              <section className="min-w-0 space-y-3">
                <h2 className="text-xl font-semibold">Library card</h2>
                <BookCard book={book} onResume={noop} onOpen={noop} />
              </section>
              <div className="min-w-0 [&_ul]:grid-cols-1">
                <ContinueListening books={[book]} onOpen={noop} onResume={noop} />
              </div>
            </div>
          )}
        </>
      ) : (
        <p>No audiobooks available.</p>
      )}
    </div>
  );
}
