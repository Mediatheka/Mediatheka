import { useState } from 'react';
import { Collection, CollectionImage, CollectionItem } from './Collection';
import { Link, useNavigate } from 'react-router-dom';
import updateChannelFollow from '../../api/actions/updateChannelFollow';
import updateChannelSubscription from '../../api/actions/updateChannelSubscription';
import useCanManageApp from '../../functions/useCanManageApp';
import type { ChannelType } from '../../pages/Channels';
import { useUserConfigStore } from '../../stores/UserConfigStore';
import NewRoutes from '../routes';
import { PresetMenu } from './PresetMenu';
import type { PresetChoice } from '../lib/channelPresets';
import { Button } from '../ui/button';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '../ui/table';
import { assertResponse, errorMessage, isoDate } from '../videoMetadata';

export function ChannelsList({
  channels,
  refresh,
}: {
  channels: ChannelType[];
  refresh: () => void;
}) {
  const admin = Boolean(useCanManageApp());
  const { view_style_channel: view } = useUserConfigStore(state => state.userConfig);
  const rows = channels.map(channel => (
    <ChannelCard
      key={channel.channel_id}
      channel={channel}
      refresh={refresh}
      admin={admin}
      view={view}
    />
  ));
  if (view === 'table') {
    return (
      <Table className="table-fixed" aria-label="Channels">
        <TableHeader>
          <TableRow>
            <TableHead>Channel</TableHead>
            <TableHead className="hidden w-32 sm:table-cell">Subscribers</TableHead>
            <TableHead className="hidden w-36 sm:table-cell">Last refreshed</TableHead>
            <TableHead className={admin ? 'w-56' : 'w-28'}>
              <span className="sr-only">{admin ? 'Follow and subscription' : 'Follow'}</span>
            </TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>{rows}</TableBody>
      </Table>
    );
  }
  return <Collection grid={view === 'grid'}>{rows}</Collection>;
}

function ChannelCard({
  channel,
  refresh,
  admin,
  view,
}: {
  channel: ChannelType;
  refresh: () => void;
  admin: boolean;
  view: string;
}) {
  const navigate = useNavigate();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const run = async (
    request: () => ReturnType<typeof updateChannelFollow>,
    failure: string,
    done?: () => void,
  ) => {
    if (pending) return;
    setPending(true);
    setError('');
    try {
      assertResponse(await request());
      refresh();
      done?.();
    } catch (caught) {
      setError(errorMessage(caught, failure));
    } finally {
      setPending(false);
    }
  };
  const subscribers = new Intl.NumberFormat().format(channel.channel_subs);
  const refreshed = isoDate(channel.channel_last_refresh);
  const identity = (
    <Link
      className="flex min-h-10 min-w-0 items-center gap-3 rounded-sm hover:underline"
      to={NewRoutes.Channel(channel.channel_id)}
      title={channel.channel_name}
    >
      <img
        className="size-10 shrink-0 rounded-full object-cover"
        src={channel.channel_thumb_url}
        alt=""
        loading="lazy"
      />
      <div className="min-w-0 flex-1">
        <h2 className="truncate text-sm font-semibold">{channel.channel_name}</h2>
        <p className={`text-xs text-muted-foreground ${view === 'table' ? 'sm:hidden' : ''}`}>
          <span>Subscribers: {subscribers}</span>
          {' · '}
          <span>Last refreshed: {refreshed}</span>
        </p>
      </div>
    </Link>
  );
  const followed = channel.channel_followed === true;
  const subscribe = (choice: PresetChoice) =>
    run(
      () => updateChannelSubscription(channel.channel_id, true, choice),
      'Subscription update failed',
      () => {
        if (choice.preset === 'custom')
          navigate(NewRoutes.ChannelConfiguration(channel.channel_id));
      },
    );
  const action = (
    <div className="flex shrink-0 flex-wrap justify-end gap-2">
      <Button
        className="min-h-10"
        variant={followed ? 'secondary' : 'default'}
        size="sm"
        disabled={pending}
        onClick={() =>
          void run(() => updateChannelFollow(channel.channel_id, !followed), 'Follow update failed')
        }
        aria-label={`${followed ? 'Unfollow' : 'Follow'} ${channel.channel_name}`}
      >
        {pending ? 'Saving…' : followed ? 'Unfollow' : 'Follow'}
      </Button>
      {admin &&
        (channel.channel_subscribed ? (
          <Button
            className="min-h-10"
            variant="secondary"
            size="sm"
            disabled={pending}
            onClick={() =>
              void run(
                () => updateChannelSubscription(channel.channel_id, false),
                'Subscription update failed',
              )
            }
            aria-label={`Unsubscribe from ${channel.channel_name}`}
          >
            {pending ? 'Saving…' : 'Unsubscribe'}
          </Button>
        ) : (
          <PresetMenu
            label={pending ? 'Saving…' : 'Subscribe'}
            ariaLabel={`Subscribe to ${channel.channel_name}`}
            disabled={pending}
            onSelect={choice => void subscribe(choice)}
          />
        ))}
      {error && (
        <p className="max-w-48 whitespace-normal text-sm text-destructive" role="alert">
          {error}
        </p>
      )}
    </div>
  );
  if (view === 'table') {
    return (
      <TableRow>
        <TableCell className="whitespace-normal">{identity}</TableCell>
        <TableCell className="hidden sm:table-cell">{subscribers}</TableCell>
        <TableCell className="hidden sm:table-cell">{refreshed}</TableCell>
        <TableCell className="text-right">{action}</TableCell>
      </TableRow>
    );
  }
  return (
    <CollectionItem
      compact={view !== 'grid'}
      media={
        <Link
          to={NewRoutes.Channel(channel.channel_id)}
          aria-label={`Open ${channel.channel_name}`}
        >
          <CollectionImage src={channel.channel_thumb_url} compact={view !== 'grid'} avatar />
        </Link>
      }
      title={
        <Link to={NewRoutes.Channel(channel.channel_id)} title={channel.channel_name}>
          {channel.channel_name}
        </Link>
      }
      metadata={
        <>
          <span>Subscribers: {subscribers}</span>
          <span>Last refreshed: {refreshed}</span>
        </>
      }
      actions={action}
    />
  );
}
