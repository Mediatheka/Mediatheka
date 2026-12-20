import { Cover, PlayToggle } from './AudiobookSheet';
import { Collection, CollectionItem } from './Collection';
import { ProgressPie } from './ProgressPie';
import { ContentTable } from './ContentTable';
import { Badge } from '../ui/badge';
import { TooltipProvider } from '../ui/tooltip';
import { countOf } from '../lib/plural';
import { listening, listenedPercent, duration, type BookSummary } from '../lib/audiobooks';
export function BookRows({
  books,
  view,
  onOpen,
  onResume,
}: {
  onOpen: (book: BookSummary) => void;
  onResume: (book: BookSummary) => void;
  books: BookSummary[];
  view: 'list' | 'table';
}) {
  const rows = books.map(book => {
    const state = listening(book);
    const percent = listenedPercent(book);
    const progress =
      state === 'finished' ? (
        'Finished'
      ) : state === 'new' ? (
        'Not Started'
      ) : book.duration > 0 ? (
        <ProgressPie value={percent} aria-label="Listened" />
      ) : (
        'In Progress'
      );
    const remaining =
      state === 'progress'
        ? duration(Math.max(0, book.duration - (book.progress?.listened ?? 0))) + ' left'
        : '';
    const series = [book.series, book.volume].filter(Boolean).join(' ');
    const parts = countOf(book.part_count, 'part', 'parts');
    const badge = book.language && <Badge variant="secondary">{book.language.toUpperCase()}</Badge>;
    const cover = (
      <div className={view === 'list' ? 'relative size-14' : 'relative size-12'}>
        <Cover book={book} className="size-full" />
        {book.ready_parts > 0 && (
          <div className="absolute inset-0 grid place-items-center">
            <PlayToggle round small book={book} onPlay={() => onResume(book)} />
          </div>
        )}
      </div>
    );
    return { book, progress, remaining, series, parts, badge, cover, percent };
  });
  if (view === 'list')
    return (
      <Collection grid={false}>
        {rows.map(({ book, progress, remaining, series, parts, badge, cover }) => (
          <CollectionItem
            key={book.id}
            compact
            media={cover}
            title={
              <button
                type="button"
                className="block max-w-full truncate hover:underline"
                title={book.title}
                onClick={() => onOpen(book)}
              >
                {book.title}
              </button>
            }
            titleBadge={badge}
            metadata={
              <span className="truncate">
                {[
                  book.author || 'Unknown Author',
                  book.narrator && 'Read by ' + book.narrator,
                  series,
                ]
                  .filter(Boolean)
                  .join(' · ')}
              </span>
            }
          >
            <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground tabular-nums">
              {progress}
              <span>{[remaining, duration(book.duration), parts].filter(Boolean).join(' · ')}</span>
            </div>
          </CollectionItem>
        ))}
      </Collection>
    );
  return (
    <TooltipProvider>
      <ContentTable
        kind="Audiobook"
        rows={rows.map(({ book, progress, remaining, series, parts, badge, cover, percent }) => ({
          id: String(book.id),
          title: book.title,
          link: (
            <button
              type="button"
              className="block max-w-full truncate hover:underline"
              onClick={() => onOpen(book)}
            >
              {book.title}
            </button>
          ),
          subtitle: book.author || 'Unknown Author',
          image: cover,
          badge,
          columns: [
            ['Narrator', book.narrator || '—', series, book.narrator || undefined],
            ['Duration', duration(book.duration), parts, book.duration],
            ['Progress', progress, remaining, percent],
            [
              'Added',
              book.created_at.slice(0, 10),
              countOf(book.chapter_count, 'chapter', 'chapters'),
              Date.parse(book.created_at),
            ],
          ],
        }))}
      />
    </TooltipProvider>
  );
}
