import { UserMinus, UserPlus } from 'lucide-react';
import { useEffect, useState } from 'react';
import loadChannelDiscover, {
  type ChannelDiscoverItem,
} from '../../api/loader/loadChannelDiscover';
import updateChannelFollow from '../../api/actions/updateChannelFollow';
import { Button } from '../ui/button';
import { assertResponse, errorMessage } from '../videoMetadata';

// Names and avatars only: the backend exposes nothing else about unfollowed channels.
export default function ChannelDiscover({ onChange }: { onChange: () => void }) {
  const [page, setPage] = useState(1);
  const [tick, setTick] = useState(0);
  const [items, setItems] = useState<ChannelDiscoverItem[]>();
  const [lastPage, setLastPage] = useState(1);
  const [error, setError] = useState('');
  const [pending, setPending] = useState('');

  useEffect(() => {
    let active = true;
    void loadChannelDiscover(page)
      .then(r => {
        assertResponse(r);
        if (!Array.isArray(r.data?.data)) throw new Error('Channel list response missing');
        if (!active) return;
        setItems(r.data.data);
        setLastPage(r.data.paginate?.last_page || 1);
      })
      .catch(e => active && setError(errorMessage(e, 'Could not load channels')));
    return () => {
      active = false;
    };
  }, [page, tick]);

  const toggle = async (channel: ChannelDiscoverItem) => {
    if (pending) return;
    setPending(channel.channel_id);
    setError('');
    try {
      assertResponse(await updateChannelFollow(channel.channel_id, !channel.channel_followed));
      setTick(n => n + 1);
      onChange();
    } catch (e) {
      setError(errorMessage(e, 'Follow update failed'));
    } finally {
      setPending('');
    }
  };

  return (
    <section aria-label="Discover Channels" className="space-y-2">
      {error && <p role="alert">{error}</p>}
      {!items ? (
        <p>Loading channels…</p>
      ) : items.length === 0 ? (
        <p>No channels indexed yet.</p>
      ) : (
        <ul className="divide-y rounded-xl border">
          {items.map(channel => (
            <li key={channel.channel_id} className="flex items-center gap-3 p-2">
              <img
                className="size-10 shrink-0 rounded-full object-cover"
                src={channel.channel_thumb_url ?? undefined}
                alt=""
                loading="lazy"
              />
              <span className="min-w-0 flex-1 truncate text-sm font-semibold">
                {channel.channel_name}
              </span>
              <Button
                variant="default"
                disabled={Boolean(pending)}
                onClick={() => void toggle(channel)}
                aria-label={`${channel.channel_followed ? 'Unfollow' : 'Follow'} ${channel.channel_name}`}
              >
                {channel.channel_followed ? (
                  <UserMinus aria-hidden="true" />
                ) : (
                  <UserPlus aria-hidden="true" />
                )}
                {channel.channel_followed ? 'Unfollow' : 'Follow'}
              </Button>
            </li>
          ))}
        </ul>
      )}
      <div className="flex items-center gap-3">
        <Button variant="outline" disabled={page <= 1} onClick={() => setPage(p => p - 1)}>
          Previous
        </Button>
        <span>
          Page {page} of {lastPage}
        </span>
        <Button variant="outline" disabled={page >= lastPage} onClick={() => setPage(p => p + 1)}>
          Next
        </Button>
      </div>
    </section>
  );
}
