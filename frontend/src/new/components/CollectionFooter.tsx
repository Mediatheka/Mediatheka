import { RotateCcw, ChevronsDown } from 'lucide-react';
import { useEffect, useRef } from 'react';
import type { PagedList } from '../lib/usePagedList';
import { Alert, AlertTitle } from '../ui/alert';
import { Button } from '../ui/button';
import PageNav from './PageNav';
import { countOf } from '../lib/plural';

// Below a collection: the pager when paging is on, otherwise loading the next batch as the
// end of the list scrolls into view. The buttons support keyboard loading and retries.
function CollectionFooter<T>({
  list,
  noun,
}: {
  list: PagedList<T>;
  /** The singular and plural word for what the collection lists. */
  noun: readonly [one: string, other: string];
}) {
  const sentinel = useRef<HTMLDivElement>(null);
  const { paging, hasMore, loadMore, loading, items } = list;
  useEffect(() => {
    const element = sentinel.current;
    if (paging || !hasMore || !element) return;
    // Recreated after every batch so a still-visible end of the list asks for the next one.
    const observer = new IntersectionObserver(
      entries => {
        if (entries.some(entry => entry.isIntersecting)) loadMore();
      },
      { rootMargin: '800px 0px' },
    );
    observer.observe(element);
    return () => observer.disconnect();
  }, [paging, hasMore, loadMore, items.length]);

  const format = new Intl.NumberFormat();
  return (
    <div className="space-y-3">
      {list.error && (
        <div className="flex items-center gap-3">
          <Alert variant="destructive">
            <AlertTitle>{list.error}</AlertTitle>
          </Alert>
          <Button variant="default" onClick={list.retry}>
            <RotateCcw aria-hidden="true" />
            Retry
          </Button>
        </div>
      )}
      {paging && (!loading || items.length > 0) ? (
        <PageNav pagination={list.pagination} page={list.page} noun={noun} />
      ) : !paging && (items.length > 0 || (!loading && !list.error)) ? (
        <div ref={sentinel} className="flex flex-wrap items-center gap-3 text-sm">
          <span className="text-muted-foreground" role="status">
            {loading
              ? 'Loading more…'
              : list.total !== undefined
                ? `${format.format(items.length)} of ${countOf(list.total, ...noun)}`
                : countOf(items.length, ...noun)}
          </span>
          {hasMore && !loading && !list.error && (
            <Button variant="secondary" onClick={loadMore}>
              <ChevronsDown aria-hidden="true" />
              Load More
            </Button>
          )}
        </div>
      ) : null}
    </div>
  );
}

export default CollectionFooter;
