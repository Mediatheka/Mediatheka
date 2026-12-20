import { useCollection } from '../lib/useCollection';
import { channelSorts } from '../lib/pageSort';
import { ContentHeading } from '../components/ContentHeading';
import { UserPlus, BellPlus } from 'lucide-react';
import { useState } from 'react';
import loadChannelList, { channelFilters } from '../../api/loader/loadChannelList';
import updateBulkChannelSubscriptions from '../../api/actions/updateBulkChannelSubscriptions';
import {
  followAllChannels,
  loadFollowAll,
  loadSubscribeAll,
  subscribeAllChannels,
} from '../../api/actions/updateAllChannels';
import useCanManageApp from '../../functions/useCanManageApp';
import { Button } from '../ui/button';
import ChannelDiscover from '../components/ChannelDiscover';
import { ChannelRequestForm, PendingChannelRequests } from '../components/ChannelRequests';
import { ChannelsList } from '../components/ChannelsList';
import { useConfirm } from '../components/useConfirm';
import { followAllConfirmation, subscribeAllConfirmation } from '../lib/bulkChannels';
import { useTaskStore } from '../lib/tasks';
import { AdminFormDialog } from '../components/AdminFormDialog';
import CollectionToolbar from '../components/CollectionToolbar';
import CollectionFooter from '../components/CollectionFooter';
import { usePagedList } from '../lib/usePagedList';
import type { ChannelType } from '../../pages/Channels';
import { errorMessage } from '../videoMetadata';
import { linkExamples, linkHelp } from '../lib/sources';

type ChannelRecord = ChannelType;
const assertResponse = (r: { status: number; error?: { error: string } }) => {
  if (r.error || r.status < 200 || r.status >= 300)
    throw new Error(r.error?.error ?? `Request failed (${r.status})`);
};

export default function Channels({
  preview,
  series = false,
}: { series?: boolean; preview?: { limit: number } } = {}) {
  const kind = series ? 'series' : 'channel';
  const label = series ? 'Series' : 'Channels';
  const noun = series ? 'series' : 'channels';
  const admin = useCanManageApp();
  const [manualCount, setCount] = useState(0);
  const count = manualCount + useTaskStore(state => state.finished);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const { confirm, dialog } = useConfirm();
  const collection = useCollection(channelSorts, {
    kind: 'channels',
    viewKey: 'view_style_channel',
    sources: series,
  });
  const sorting = collection.state;
  const filtered = Boolean(
    sorting.terms || sorting.source || sorting.followed || sorting.subscribed !== null,
  );
  const list = usePagedList<ChannelRecord>({
    query: kind + collection.key,
    revision: String(count),
    failure: `Could not load ${noun}`,
    load: async page => {
      if (sorting.subscribed === 'none' || sorting.source === 'none') return { items: [] };
      const r = await loadChannelList(
        page,
        sorting.subscribed,
        sorting.followed,
        sorting,
        sorting.terms,
        kind,
      );
      assertResponse(r);
      if (!Array.isArray(r.data?.data)) throw new Error('Channel list response missing');
      return { items: r.data.data, pagination: r.data.paginate };
    },
  });
  const refresh = () => setCount(n => n + 1);

  const subscribeMany = async (ids: string) => {
    setNotice('');
    assertResponse(await updateBulkChannelSubscriptions(ids, true));
    setNotice('Subscribing in the background.');
    refresh();
  };

  const bulk = async (run: () => Promise<string | undefined>, failure: string) => {
    if (pending) return;
    setPending(true);
    setError('');
    setNotice('');
    try {
      const done = await run();
      if (done === undefined) return;
      setNotice(done);
      refresh();
    } catch (e) {
      setError(errorMessage(e, failure));
    } finally {
      setPending(false);
    }
  };
  const followAll = () =>
    bulk(async () => {
      if (sorting.subscribed === 'none' || sorting.source === 'none') return undefined;
      const filters = channelFilters(
        kind,
        sorting.subscribed,
        sorting.followed,
        sorting.source,
        sorting.terms,
      ).toString();
      const summary = await loadFollowAll(filters);
      assertResponse(summary);
      if (!summary.data) throw new Error('Channel count missing');
      if (!summary.data.count) return `You already follow every matching ${kind}.`;
      if (!(await confirm(followAllConfirmation(summary.data.count, series)))) return undefined;
      assertResponse(await followAllChannels(filters));
      return `You now follow every matching ${kind}.`;
    }, `Could not follow all ${noun}`);
  const subscribeAll = () =>
    bulk(async () => {
      const summary = await loadSubscribeAll();
      assertResponse(summary);
      if (!summary.data) throw new Error('Channel count missing');
      if (!summary.data.count) return 'Every available channel is already subscribed.';
      if (!(await confirm(subscribeAllConfirmation(summary.data)))) return undefined;
      assertResponse(await subscribeAllChannels());
      return 'Subscribing to all channels in the background.';
    }, 'Could not subscribe to all channels');

  return (
    <main className="space-y-4">
      {dialog}
      {!preview && <title>{`Mediatheka | ${label}`}</title>}
      <ContentHeading title={label} count={list.total}>
        <Button
          variant="secondary"
          disabled={pending || !list.items.length || sorting.followed}
          onClick={() => void followAll()}
        >
          <UserPlus aria-hidden="true" />
          Follow all
        </Button>
        {!series && !admin && (
          <details className="max-w-full">
            <summary className="cursor-pointer rounded-md border px-3 py-2 text-sm font-medium">
              Find channels to follow
            </summary>
            <div className="mt-2 space-y-4">
              <ChannelRequestForm onChange={refresh} />
              <ChannelDiscover onChange={refresh} />
            </div>
          </details>
        )}
        {admin && !series && (
          <>
            <AdminFormDialog
              trigger="Add channels"
              icon={BellPlus}
              title="Add channels"
              description={linkHelp.channels}
              label="Channel IDs, URLs, or video URLs"
              placeholder={linkExamples.channel.join('\n')}
              submit="Subscribe"
              pendingSubmit="Subscribing…"
              failure="Could not subscribe"
              multiline
              onSubmit={subscribeMany}
            />
            <Button
              variant="secondary"
              disabled={pending || filtered}
              onClick={() => void subscribeAll()}
            >
              <BellPlus aria-hidden="true" />
              Subscribe all
            </Button>
          </>
        )}
      </ContentHeading>
      {error && <p role="alert">{error}</p>}
      {notice && <p role="status">{notice}</p>}
      {!series && admin && <PendingChannelRequests onChange={refresh} />}
      {list.invalidPage && <p role="alert">Invalid page. Showing the first page.</p>}
      <CollectionToolbar
        collection={collection}
        searchLabel={series ? 'Search series' : undefined}
        previewGrid={Boolean(preview)}
      />
      {list.loading && list.items.length === 0 ? (
        <p role="status">Loading {noun}…</p>
      ) : list.items.length === 0 && !list.error ? (
        <p>No {noun} found.</p>
      ) : (
        <ChannelsList
          view={preview ? 'grid' : collection.view}
          channels={preview ? list.items.slice(0, preview.limit) : list.items}
          refresh={refresh}
        />
      )}
      {!preview && <CollectionFooter list={list} noun={[kind, noun]} />}
    </main>
  );
}
