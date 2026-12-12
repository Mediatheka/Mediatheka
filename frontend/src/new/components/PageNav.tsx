import { useSearchParams } from 'react-router-dom';
import type { PaginationType } from '../../components/Pagination';
import { nextPage } from '../pagination';
import { Button } from '../ui/button';
import { countOf } from '../lib/plural';

// Shared pager for collections; the page lives in the ?page= search parameter.
function PageNav({
  pagination,
  page,
  noun,
}: {
  pagination?: PaginationType;
  page: number;
  /** The singular and plural word for what the collection lists. */
  noun?: readonly [one: string, other: string];
}) {
  const [, setParams] = useSearchParams();
  const go = (target: number | undefined) => {
    if (target === undefined) return;
    setParams(previous => {
      const next = new URLSearchParams(previous);
      if (target <= 1) next.delete('page');
      else next.set('page', String(target));
      return next;
    });
  };
  const format = new Intl.NumberFormat();
  const current = pagination?.current_page || page || 1;
  const following = nextPage(pagination);
  const last = pagination?.last_page;
  return (
    <nav
      aria-label="Pagination"
      className="flex flex-wrap items-center gap-3 pointer-coarse:[&_button]:min-h-11"
    >
      <Button variant="outline" disabled={page <= 1} onClick={() => go(page - 1)}>
        Previous
      </Button>
      <span>
        Page {current}
        {noun &&
          pagination?.total_hits !== undefined &&
          ` · ${countOf(pagination.total_hits, ...noun)}`}
      </span>
      <Button variant="outline" disabled={following === undefined} onClick={() => go(following)}>
        Next
      </Button>
      {last ? (
        <Button variant="outline" disabled={current >= last} onClick={() => go(last)}>
          Last ({format.format(last)})
        </Button>
      ) : null}
    </nav>
  );
}

export default PageNav;
