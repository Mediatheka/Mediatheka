import { RotateCcw } from 'lucide-react';
import { useEffect, useId, useState } from 'react';
import loadDownloadQueue from '../../api/loader/loadDownloadQueue';
import loadIgnoredSummary from '../../api/loader/loadIgnoredSummary';
import {
  assertDownloadResponse,
  assertIgnoredSummary,
  IGNORE_GROUPS,
  type DownloadRecord,
  type IgnoredSummary,
  type IgnoreReasonKey,
} from '../lib/download';
import { usePagedList } from '../lib/usePagedList';
import { errorMessage } from '../videoMetadata';
import { Badge } from '../ui/badge';
import { Button } from '../ui/button';
import { Card } from '../ui/card';
import CollectionFooter from './CollectionFooter';
import { Collection } from './Collection';
import { DownloadItem } from './DownloadItem';
import { useSettled } from '../lib/useSettled';
import { PinnedSearch } from './PinnedSearch';
import { countOf, plural } from '../lib/plural';

const number = new Intl.NumberFormat();
const videosText = (count: number) => countOf(count, 'video', 'videos');

/**
 * The ignored download queue entries, grouped by why they are ignored: with a channel ID that channel's,
 * without one those of every channel, indexed or not. The search narrows the groups and their counts.
 */
export function IgnoredVideos({
  channelId,
  revision,
  refresh,
}: {
  channelId?: string;
  /** Changes when the surrounding page reloads, so counts and lists follow every action. */
  revision: number;
  refresh: () => void;
}) {
  const global = channelId === undefined;
  const [search, setSearch] = useState('');
  const query = useSettled(search).trim();
  const [retry, setRetry] = useState(0);
  const key = JSON.stringify([channelId, revision, retry, query]);
  const [result, setResult] = useState<{ key: string; data?: IgnoredSummary; error?: string }>();
  // How many there are without a search, for the field's placeholder.
  const [all, setAll] = useState<number>();
  // The last counts stay while a reload runs, so open lists keep their place after an action.
  const summary = result?.data;
  const error = result?.key === key ? result.error : undefined;

  useEffect(() => {
    let active = true;
    void loadIgnoredSummary(channelId, query)
      .then(response => {
        const data = assertIgnoredSummary(response);
        if (!active) return;
        setResult({ key, data });
        if (!query) setAll(data.total);
      })
      .catch(caught => {
        if (active)
          setResult(previous => ({
            key,
            data: previous?.data,
            error: errorMessage(caught, 'Could not load ignored videos'),
          }));
      });
    return () => {
      active = false;
    };
  }, [channelId, query, key]);

  const headingId = useId();
  return (
    <section className="space-y-2" aria-labelledby={headingId}>
      <PinnedSearch
        id="ignored-search"
        belowNav={global}
        value={search}
        onChange={setSearch}
        placeholder={
          all === undefined
            ? 'Search ignored videos'
            : global
              ? `Search ${countOf(all, 'ignored video', 'ignored videos')} and ${plural(all, 'its channel', 'their channels')}`
              : `Search ${countOf(all, 'ignored video', 'ignored videos')} of this channel`
        }
        status={
          query && summary && result?.key === key
            ? `${countOf(summary.total, 'ignored video', 'ignored videos')} found.`
            : ''
        }
      />
      <h2 id={headingId} className="px-1 text-sm font-semibold">
        Ignored videos
      </h2>
      {error && (
        <p role="alert" className="text-sm">
          {error}{' '}
          <Button variant="default" onClick={() => setRetry(value => value + 1)}>
            <RotateCcw aria-hidden="true" />
            Retry
          </Button>
        </p>
      )}
      {!summary ? (
        !error && (
          <p role="status" className="px-1 text-sm text-muted-foreground">
            Loading ignored videos…
          </p>
        )
      ) : summary.total === 0 ? (
        <Card className="px-4 py-2 text-sm text-muted-foreground">
          {query
            ? 'No ignored video found.'
            : global
              ? 'No ignored videos.'
              : 'This channel has no ignored videos.'}
        </Card>
      ) : (
        IGNORE_GROUPS.filter(group => summary.reasons[group.reason] > 0).map(group => (
          <IgnoredGroup
            key={group.reason}
            channelId={channelId}
            search={query}
            reason={group.reason}
            label={group.label}
            help={group.help}
            count={summary.reasons[group.reason]}
            revision={revision}
            refresh={refresh}
          />
        ))
      )}
    </section>
  );
}

function IgnoredGroup({
  channelId,
  search,
  reason,
  label,
  help,
  count,
  revision,
  refresh,
}: {
  channelId?: string;
  search: string;
  reason: IgnoreReasonKey;
  label: string;
  help: string;
  count: number;
  revision: number;
  refresh: () => void;
}) {
  // On a channel, ignores by hand are decisions to review one by one, so their list is always there. The
  // system's own reasons, and every group across all channels, are listed on request.
  const always = reason === 'none' && channelId !== undefined;
  const [open, setOpen] = useState(always);
  const headingId = useId();
  const list = (
    <IgnoredList
      channelId={channelId}
      search={search}
      reason={reason}
      enabled={open}
      revision={revision}
      refresh={refresh}
    />
  );
  return (
    <Card className="gap-2 px-4 py-3" aria-labelledby={headingId} role="region">
      <h3 id={headingId} className="flex items-center gap-2 text-sm font-medium">
        {label}
        <Badge variant="secondary" className="tabular-nums">
          {number.format(count)}
        </Badge>
      </h3>
      <p className="text-sm text-muted-foreground">{help}</p>
      {always ? (
        list
      ) : (
        <details onToggle={event => setOpen((event.target as HTMLDetailsElement).open)}>
          <summary className="cursor-pointer text-sm font-medium underline-offset-4 hover:underline pointer-coarse:py-2">
            List {videosText(count)}
          </summary>
          <div className="pt-2">{list}</div>
        </details>
      )}
    </Card>
  );
}

function IgnoredList({
  channelId,
  search,
  reason,
  enabled,
  revision,
  refresh,
}: {
  channelId?: string;
  search: string;
  reason: IgnoreReasonKey;
  enabled: boolean;
  revision: number;
  refresh: () => void;
}) {
  const list = usePagedList<DownloadRecord>({
    enabled,
    inline: true,
    query: JSON.stringify([channelId, reason, search]),
    revision: String(revision),
    failure: 'Could not load ignored videos',
    load: async page => {
      const data = assertDownloadResponse(
        await loadDownloadQueue({
          page,
          channelId,
          filter: 'ignore',
          ignoreReason: reason,
          contains: search,
        }),
      );
      return {
        items: data.data,
        pagination: {
          ...data.paginate,
          last_page: data.paginate.last_page || undefined,
          next_pages: data.paginate.next_pages as [] | undefined,
          prev_pages: data.paginate.prev_pages || undefined,
        },
      };
    },
  });
  if (!enabled) return null;
  return (
    <div className="space-y-2">
      {list.loading && list.items.length === 0 ? (
        <p role="status" className="text-sm text-muted-foreground">
          Loading videos…
        </p>
      ) : (
        <Collection grid={false}>
          {list.items.map(item => (
            <DownloadItem key={item.youtube_id} download={item} refresh={refresh} />
          ))}
        </Collection>
      )}
      <CollectionFooter list={list} noun={['video', 'videos']} />
    </div>
  );
}
