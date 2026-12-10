import { CircleCheck, CircleX, Send } from 'lucide-react';
import { useEffect, useState } from 'react';
import { createChannelRequest, decideChannelRequest } from '../../api/actions/updateChannelRequest';
import {
  loadChannelRequests,
  loadPendingChannelRequests,
  type ChannelRequestItem,
} from '../../api/loader/loadChannelRequests';
import { Link } from 'react-router-dom';
import type { PresetChoice } from '../lib/channelPresets';
import NewRoutes from '../routes';
import { PresetMenu } from './PresetMenu';
import { Button } from '../ui/button';
import { Input } from '../ui/input';
import { assertResponse, errorMessage } from '../videoMetadata';

function useRequests(load: typeof loadChannelRequests, tick: number, onError: (m: string) => void) {
  const [items, setItems] = useState<ChannelRequestItem[]>();
  useEffect(() => {
    let active = true;
    void load()
      .then(r => {
        assertResponse(r);
        if (!Array.isArray(r.data?.data)) throw new Error('Request list response missing');
        if (active) setItems(r.data.data);
      })
      .catch(e => active && onError(errorMessage(e, 'Could not load requests')));
    return () => {
      active = false;
    };
  }, [load, tick, onError]);
  return items;
}

// Regular users: ask admins to add a channel that is not indexed yet.
export function ChannelRequestForm({ onChange }: { onChange: () => void }) {
  const [url, setUrl] = useState('');
  const [tick, setTick] = useState(0);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [pending, setPending] = useState(false);
  const items = useRequests(loadChannelRequests, tick, setError);

  const submit = async () => {
    if (!url.trim() || pending) return;
    setPending(true);
    setError('');
    setNotice('');
    try {
      const r = await createChannelRequest(url.trim());
      assertResponse(r);
      setNotice(
        r.data?.result === 'indexed'
          ? 'Channel is already indexed and now in your library.'
          : 'Request sent. An administrator will review it.',
      );
      setUrl('');
      setTick(n => n + 1);
      onChange();
    } catch (e) {
      setError(errorMessage(e, 'Could not send request'));
    } finally {
      setPending(false);
    }
  };

  return (
    <section aria-label="Request a channel" className="space-y-2">
      <form
        className="flex flex-wrap items-end gap-2"
        onSubmit={e => {
          e.preventDefault();
          void submit();
        }}
      >
        <label className="text-sm">
          Request a channel
          <Input
            className="w-80 max-w-full"
            value={url}
            maxLength={300}
            onChange={e => setUrl(e.target.value)}
            placeholder="Channel URL, @handle or UC… ID"
          />
        </label>
        <Button disabled={pending || !url.trim()}>
          <Send aria-hidden="true" />
          {pending ? 'Working…' : 'Request channel'}
        </Button>
      </form>
      {error && <p role="alert">{error}</p>}
      {notice && <p role="status">{notice}</p>}
      {items && items.length > 0 && (
        <ul aria-label="Your channel requests" className="divide-y rounded-xl border">
          {items.map(item => (
            <li key={item.id} className="flex flex-wrap items-center gap-2 p-2 text-sm">
              <span className="min-w-0 flex-1 truncate">{item.url}</span>
              <span className="font-semibold">{item.status}</span>
              {item.reason && <span className="text-muted-foreground">{item.reason}</span>}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

// Custom approval: the channel is indexed later, so there is nothing to configure yet.
/** @public Loaded by new-channel-requests.mjs through SSR. */
export function CustomApprovalNotice({
  url,
  channelId,
}: {
  url: string;
  channelId: string | null;
}) {
  return (
    <p role="status">
      Approved {url}. The channel will appear on Channels once it is indexed; its Configuration tab
      is available there.
      {channelId && (
        <>
          {' '}
          <Link className="underline" to={NewRoutes.ChannelConfiguration(channelId)}>
            Open Configuration
          </Link>
        </>
      )}
    </p>
  );
}

// Admins: decide pending requests.
export function PendingChannelRequests({ onChange }: { onChange: () => void }) {
  const [tick, setTick] = useState(0);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(0);
  const [reasons, setReasons] = useState<Record<number, string>>({});
  const items = useRequests(loadPendingChannelRequests, tick, setError);

  const [customNotice, setCustomNotice] = useState<{ url: string; channelId: string | null }>();
  const decide = async (item: ChannelRequestItem, approve: boolean, choice?: PresetChoice) => {
    if (busy) return;
    setBusy(item.id);
    setError('');
    try {
      assertResponse(
        await decideChannelRequest(item.id, approve, reasons[item.id]?.trim() ?? '', choice),
      );
      setTick(n => n + 1);
      onChange();
      setCustomNotice(
        approve && choice?.preset === 'custom'
          ? { url: item.url, channelId: item.channel_id ?? null }
          : undefined,
      );
    } catch (e) {
      setError(errorMessage(e, 'Could not save decision'));
    } finally {
      setBusy(0);
    }
  };

  if (!items?.length && !error && !customNotice) return null;
  return (
    <section aria-label="Pending channel requests" className="space-y-2">
      <h2 className="text-lg font-semibold">Channel requests</h2>
      {error && <p role="alert">{error}</p>}
      {customNotice && <CustomApprovalNotice {...customNotice} />}
      <ul className="divide-y rounded-xl border">
        {items?.map(item => (
          <li key={item.id} className="flex flex-wrap items-center gap-2 p-2 text-sm">
            <span className="min-w-0 flex-1 truncate">
              {item.url}
              <span className="text-muted-foreground">
                {' '}
                · {item.requested_by}
                {(item.requesters ?? 1) > 1 && ` +${(item.requesters ?? 1) - 1}`}
              </span>
            </span>
            <Input
              className="w-48"
              aria-label={`Reason for ${item.url} (optional)`}
              maxLength={500}
              placeholder="Reason (optional)"
              value={reasons[item.id] ?? ''}
              onChange={e => setReasons(r => ({ ...r, [item.id]: e.target.value }))}
            />
            <PresetMenu
              admin
              label="Approve"
              icon={CircleCheck}
              ariaLabel={`Approve ${item.url}`}
              disabled={Boolean(busy)}
              onSelect={choice => void decide(item, true, choice)}
            />
            <Button
              variant="secondary"
              disabled={Boolean(busy)}
              aria-label={`Reject ${item.url}`}
              onClick={() => void decide(item, false)}
            >
              <CircleX aria-hidden="true" />
              Reject
            </Button>
          </li>
        ))}
      </ul>
    </section>
  );
}
