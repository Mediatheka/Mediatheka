import { useCallback, useEffect, useEffectEvent, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import type { PaginationType } from '../../components/Pagination';
import { useUserConfigStore } from '../../stores/UserConfigStore';
import { nextPage, requestedPage } from '../pagination';
import { errorMessage } from '../videoMetadata';

export type PageResult<T> = { items: T[]; pagination?: PaginationType };

type State<T> = { query: string; revision: string; pages: PageResult<T>[]; error: string };

/**
 * One list, loaded page by page. With paging on, it shows the ?page= from the URL. With paging
 * off (the default), it starts at page 1 and appends the next page each time loadMore runs.
 * A new query starts over; a new revision reloads the pages already shown, keeping the place.
 * An inline list, one of several on a page, always appends: the URL's ?page= is not its own.
 */
export function usePagedList<T>({
  query,
  revision = '',
  load,
  failure = 'Could not load items',
  enabled = true,
  full = false,
  inline = false,
}: {
  enabled?: boolean;
  full?: boolean;
  inline?: boolean;
  query: string;
  revision?: string;
  load: (page: number) => Promise<PageResult<T>>;
  failure?: string;
}) {
  const { paging: pagingSetting, page_size: pageSize } = useUserConfigStore(
    state => state.userConfig,
  );
  const paging = pagingSetting && !inline;
  const [params] = useSearchParams();
  const requested = requestedPage(params.get('page'), pageSize, full);
  const urlPage = Math.max(1, requested ?? 1);
  const key = JSON.stringify([query, pageSize, paging, paging ? urlPage : 0]);
  const [state, setState] = useState<State<T>>({ query: '', revision: '', pages: [], error: '' });
  const [wanted, setWanted] = useState({ key, count: 1 });
  const count = paging ? 1 : wanted.key === key ? wanted.count : 1;
  const current = state.query === key;
  const pages = current ? state.pages : [];
  const failed = current && state.revision === revision && Boolean(state.error);
  const reload = !current || state.revision !== revision;
  const loading = enabled && !failed && (reload || pages.length < count);
  const fetchPage = useEffectEvent((page: number) => load(page));

  useEffect(() => {
    if (!enabled || failed || (!reload && pages.length >= count)) return;
    let active = true;
    const from = reload ? 1 : pages.length + 1;
    const numbers = paging
      ? [urlPage]
      : Array.from({ length: count - from + 1 }, (_, index) => from + index);
    void Promise.all(numbers.map(number => fetchPage(number)))
      .then(results => {
        if (!active) return;
        setState(previous => ({
          query: key,
          revision,
          error: '',
          pages: reload ? results : [...(previous.query === key ? previous.pages : []), ...results],
        }));
      })
      .catch(caught => {
        if (!active) return;
        setState(previous => ({
          query: key,
          revision,
          error: errorMessage(caught, failure),
          pages: previous.query === key ? previous.pages : [],
        }));
      });
    return () => {
      active = false;
    };
  }, [enabled, key, revision, count, reload, failed, pages.length, paging, urlPage, failure]);

  const pagination = pages.at(-1)?.pagination;
  const hasMore = !paging && nextPage(pagination) !== undefined;
  const loadMore = useCallback(() => {
    if (loading || failed || !hasMore) return;
    setWanted({ key, count: pages.length + 1 });
  }, [loading, failed, hasMore, key, pages.length]);
  const retry = useCallback(
    () => setState(previous => ({ ...previous, revision: `${previous.revision}:retry` })),
    [],
  );

  return {
    items: pages.flatMap(page => page.items),
    pagination,
    total: pages[0]?.pagination?.total_hits,
    paging,
    page: urlPage,
    invalidPage: paging && requested === null,
    loading,
    error: failed ? state.error : '',
    hasMore,
    loadMore,
    retry,
  };
}

export type PagedList<T> = ReturnType<typeof usePagedList<T>>;
