import { UserPlus, BellPlus } from 'lucide-react';
import { useState } from 'react';
import loadChannelList from '../../api/loader/loadChannelList';
import updateBulkChannelSubscriptions from '../../api/actions/updateBulkChannelSubscriptions';
import {
  followAllChannels,
  loadFollowAll,
  loadSubscribeAll,
  subscribeAllChannels,
} from '../../api/actions/updateAllChannels';
import useCanManageApp from '../../functions/useCanManageApp';
import { useUserConfigStore } from '../../stores/UserConfigStore';
import { Button } from '../ui/button';
import ChannelDiscover from '../components/ChannelDiscover';
import { ChannelRequestForm, PendingChannelRequests } from '../components/ChannelRequests';
import { ChannelsList } from '../components/ChannelsList';
import { useConfirm } from '../components/useConfirm';
import { followAllConfirmation, subscribeAllConfirmation } from '../lib/bulkChannels';
import { useTaskStore } from '../lib/tasks';
import { Input } from '../ui/input';
import { AdminFormDialog } from '../components/AdminFormDialog';
import CollectionToolbar from '../components/CollectionToolbar';
import CollectionFooter from '../components/CollectionFooter';
import { usePagedList } from '../lib/usePagedList';
import type { ChannelType } from '../../pages/Channels';
import { errorMessage } from '../videoMetadata';

type ChannelRecord = ChannelType;
const assertResponse = (r: { status: number; error?: { error: string } }) => {
  if (r.error || r.status < 200 || r.status >= 300)
    throw new Error(r.error?.error ?? `Request failed (${r.status})`);
};

export default function Channels() {
  const { userConfig } = useUserConfigStore();
  const admin = useCanManageApp();
  const [manualCount, setCount] = useState(0);
  const count = manualCount + useTaskStore(state => state.finished);
  const [nameFilter, setNameFilter] = useState('');
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const { confirm, dialog } = useConfirm();
  const list = usePagedList<ChannelRecord>({
    query: JSON.stringify([userConfig.show_subed_only, userConfig.show_followed_only]),
    revision: String(count),
    failure: 'Could not load channels',
    load: async page => {
      const r = await loadChannelList(
        page,
        userConfig.show_subed_only,
        userConfig.show_followed_only,
      );
      assertResponse(r);
      if (!Array.isArray(r.data?.data)) throw new Error('Channel list response missing');
      return { items: r.data.data, pagination: r.data.paginate };
    },
  });
  const filteredChannels = list.items.filter(c =>
    c.channel_name.toLocaleLowerCase().includes(nameFilter.trim().toLocaleLowerCase()),
  );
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
      const summary = await loadFollowAll();
      assertResponse(summary);
      if (!summary.data) throw new Error('Channel count missing');
      if (!summary.data.count) return 'You already follow every channel.';
      if (!(await confirm(followAllConfirmation(summary.data.count)))) return undefined;
      assertResponse(await followAllChannels());
      return 'You now follow every channel.';
    }, 'Could not follow all channels');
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
      <header className="flex flex-wrap items-center justify-between gap-3">
        <title>YouTube Archivar | Channels</title>
        <h1 className="sr-only">Channels</h1>
        <div className="flex flex-wrap items-center gap-2">
          <Button variant="secondary" disabled={pending} onClick={() => void followAll()}>
            <UserPlus aria-hidden="true" />
            Follow all
          </Button>
          {!admin && (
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
        </div>
        {admin && (
          <div className="flex flex-wrap items-center gap-2">
            <AdminFormDialog
              trigger="Add channels"
              icon={BellPlus}
              title="Add channels"
              description="One channel ID, channel URL or video URL per line."
              label="Channel IDs, URLs, or video URLs"
              placeholder="https://www.youtube.com/@channel"
              submit="Subscribe"
              pendingSubmit="Subscribing…"
              failure="Could not subscribe"
              multiline
              onSubmit={subscribeMany}
            />
            <Button variant="secondary" disabled={pending} onClick={() => void subscribeAll()}>
              <BellPlus aria-hidden="true" />
              Subscribe all
            </Button>
          </div>
        )}
      </header>
      {error && <p role="alert">{error}</p>}
      {notice && <p role="status">{notice}</p>}
      {admin && <PendingChannelRequests onChange={refresh} />}
      {list.invalidPage && <p role="alert">Invalid page. Showing the first page.</p>}
      <CollectionToolbar followed subscribed="show_subed_only" view="view_style_channel">
        <Input
          className="w-48"
          aria-label="Filter by name"
          placeholder="Filter by name"
          value={nameFilter}
          onChange={e => setNameFilter(e.target.value)}
        />
      </CollectionToolbar>
      {list.loading && list.items.length === 0 ? (
        <p role="status">Loading channels…</p>
      ) : filteredChannels.length === 0 && !list.error ? (
        <p>No channels found.</p>
      ) : (
        <ChannelsList channels={filteredChannels} refresh={refresh} />
      )}
      <CollectionFooter list={list} noun={['channel', 'channels']} />
    </main>
  );
}
