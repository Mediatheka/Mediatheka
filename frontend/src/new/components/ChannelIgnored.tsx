import { RotateCcw } from 'lucide-react';
import { useEffect, useId, useState, type ReactNode } from 'react';
import { Link } from 'react-router-dom';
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
import NewRoutes from '../routes';

const videosText = (count: number) => `${count} ${count === 1 ? 'video' : 'videos'}`;

/** A channel's ignored download queue entries, grouped by why they are ignored. */
export function ChannelIgnored({
  channelId,
  revision,
  refresh,
}: {
  channelId: string;
  /** Changes when the channel page reloads, so counts and lists follow every action. */
  revision: number;
  refresh: () => void;
}) {
  const [retry, setRetry] = useState(0);
  const key = JSON.stringify([channelId, revision, retry]);
  const [result, setResult] = useState<{
    key: string;
    channelId: string;
    data?: IgnoredSummary;
    error?: string;
  }>();
  // The last counts stay while a reload runs, so open lists keep their place after an action.
  const summary = result?.channelId === channelId ? result.data : undefined;
  const error = result?.key === key ? result.error : undefined;

  useEffect(() => {
    let active = true;
    void loadIgnoredSummary(channelId)
      .then(response => {
        const data = assertIgnoredSummary(response);
        if (active) setResult({ key, channelId, data });
      })
      .catch(caught => {
        if (active)
          setResult(previous => ({
            key,
            channelId,
            data: previous?.channelId === channelId ? previous.data : undefined,
            error: errorMessage(caught, 'Could not load ignored videos'),
          }));
      });
    return () => {
      active = false;
    };
  }, [channelId, key]);

  const headingId = useId();
  return (
    <section className="space-y-2" aria-labelledby={headingId}>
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
          This channel has no ignored videos.
        </Card>
      ) : (
        IGNORE_GROUPS.filter(group => summary.reasons[group.reason] > 0).map(group => (
          <IgnoredGroup
            key={group.reason}
            channelId={channelId}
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
  reason,
  label,
  help,
  count,
  revision,
  refresh,
}: {
  channelId: string;
  reason: IgnoreReasonKey;
  label: string;
  help: string;
  count: number;
  revision: number;
  refresh: () => void;
}) {
  // Ignores by hand are decisions to review one by one; the system's own reasons are listed on request.
  const byHand = reason === 'none';
  const [open, setOpen] = useState(byHand);
  const headingId = useId();
  const list = (
    <IgnoredList
      channelId={channelId}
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
          {count}
        </Badge>
      </h3>
      <p className="text-sm text-muted-foreground">{help}</p>
      {byHand ? (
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
  reason,
  enabled,
  revision,
  refresh,
}: {
  channelId: string;
  /** Without a reason, every ignored entry of the channel. */
  reason?: IgnoreReasonKey;
  enabled: boolean;
  revision: number;
  refresh: () => void;
}) {
  const list = usePagedList<DownloadRecord>({
    enabled,
    inline: true,
    query: JSON.stringify([channelId, reason]),
    revision: String(revision),
    failure: 'Could not load ignored videos',
    load: async page => {
      const data = assertDownloadResponse(
        await loadDownloadQueue({ page, channelId, filter: 'ignore', ignoreReason: reason }),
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
      <CollectionFooter list={list} noun="videos" />
    </div>
  );
}

/**
 * The channels with ignored entries and their counts. An indexed channel links to its Filter & Ignore tab;
 * a channel that is not indexed has no page, so its entries are listed here, loaded once its list is opened.
 * An action reloads that list and, through refresh, the counts.
 */
export function IgnoredChannelList({
  channels,
  refresh,
}: {
  channels: IgnoredSummary['channels'];
  refresh: () => void;
}) {
  const number = new Intl.NumberFormat();
  return (
    <ul className="text-sm">
      {channels.map(channel => {
        const count = (
          <span className="tabular-nums text-muted-foreground">{number.format(channel.count)}</span>
        );
        return (
          <li key={channel.channel_id}>
            {channel.channel_indexed ? (
              <div className="flex min-h-9 items-center justify-between gap-4">
                <Link
                  className="min-w-0 [overflow-wrap:anywhere] underline-offset-4 hover:underline"
                  to={NewRoutes.ChannelFilter(channel.channel_id)}
                >
                  {channel.channel_name}
                </Link>
                {count}
              </div>
            ) : (
              <UnindexedChannel channel={channel} count={count} refresh={refresh} />
            )}
          </li>
        );
      })}
    </ul>
  );
}

function UnindexedChannel({
  channel,
  count,
  refresh,
}: {
  channel: IgnoredSummary['channels'][number];
  count: ReactNode;
  refresh: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [revision, setRevision] = useState(0);
  return (
    <details
      className="py-1"
      onToggle={event => setOpen((event.target as HTMLDetailsElement).open)}
    >
      <summary className="flex min-h-9 cursor-pointer items-center justify-between gap-4">
        <span className="min-w-0 [overflow-wrap:anywhere]">
          {/* Rows without a channel ID come from lookups that found no channel. */}
          {channel.channel_id ? channel.channel_name : 'Unknown channel'}{' '}
          <span className="text-muted-foreground">· not indexed</span>
        </span>
        {count}
      </summary>
      <IgnoredList
        channelId={channel.channel_id}
        enabled={open}
        revision={revision}
        refresh={() => {
          setRevision(value => value + 1);
          refresh();
        }}
      />
    </details>
  );
}
