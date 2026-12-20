import { BellOff, BellPlus, UserMinus, UserPlus } from 'lucide-react';
import { channelRow, type Stats } from './contentRows';
import loadChannelAggs from '../../api/loader/loadChannelAggs';
import { useEffect, useEffectEvent, useState } from 'react';
import { Collection, CollectionImage, CollectionItem } from './Collection';
import { Link } from 'react-router-dom';
import updateChannelFollow from '../../api/actions/updateChannelFollow';
import updateChannelSubscription from '../../api/actions/updateChannelSubscription';
import useCanManageApp from '../../functions/useCanManageApp';
import type { ChannelType } from '../../pages/Channels';
import { useUserConfigStore } from '../../stores/UserConfigStore';
import NewRoutes from '../routes';
import { PresetMenu } from './PresetMenu';
import type { PresetChoice } from '../lib/channelPresets';
import { Button } from '../ui/button';
import { useCoarsePointer } from '../lib/buttonSize';
import { ContentTable } from './ContentTable';
import { assertResponse, errorMessage, isoDate } from '../videoMetadata';
import { channelProfile } from '../lib/sources';
import { SourceBadges } from './SourceBadges';

export function ChannelsList({
  channels: items,
  refresh,
  view: override,
}: {
  channels: ChannelType[];
  refresh: () => void;
  view?: 'grid' | 'list' | 'table';
}) {
  const admin = Boolean(useCanManageApp());
  const preference = useUserConfigStore(state => state.userConfig.view_style_channel);
  const channels = items.filter(item => item.kind !== 'films');
  const view = override ?? preference;
  const rows = channels.map(channel => (
    <ChannelCard
      key={channel.channel_id}
      channel={channel}
      refresh={refresh}
      admin={admin}
      view={view}
    />
  ));
  if (view === 'table') return <ChannelTable channels={channels} refresh={refresh} admin={admin} />;
  return <Collection grid={view === 'grid'}>{rows}</Collection>;
}

function ChannelTable({
  channels,
  admin,
  refresh,
}: {
  channels: ChannelType[];
  admin: boolean;
  refresh: () => void;
}) {
  const [stats, setStats] = useState<Record<string, Stats>>({});
  const ids = channels.map(c => c.channel_id).join(',');
  const missing = useEffectEvent((keys: string) =>
    keys.split(',').filter(id => id && !(id in stats)),
  );
  useEffect(() => {
    let active = true;
    const queue = missing(ids);
    async function load() {
      while (active && queue.length) {
        const id = queue.shift();
        if (!id) return;
        const data = await loadChannelAggs(id)
          .then(r => r.data ?? null)
          .catch(() => null);
        if (active) setStats(prev => ({ ...prev, [id]: data }));
      }
    }
    for (let i = 0; i < 4; i++) void load();
    return () => {
      active = false;
    };
  }, [ids]);
  return (
    <ContentTable
      kind={channels.every(channel => channel.kind === 'series') ? 'Series' : 'Channel'}
      actionLabel="follow and subscription status"
      rows={channels.map(channel => ({
        ...channelRow(
          channel,
          stats[channel.channel_id],
          <ChannelCard view="table" channel={channel} admin={admin} refresh={refresh} />,
        ),
        link: (
          <Link to={NewRoutes.Owner(channel.channel_id, channel.kind)}>{channel.channel_name}</Link>
        ),
      }))}
    />
  );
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
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const run = async (request: () => ReturnType<typeof updateChannelFollow>, failure: string) => {
    if (pending) return;
    setPending(true);
    setError('');
    try {
      assertResponse(await request());
      refresh();
    } catch (caught) {
      setError(errorMessage(caught, failure));
    } finally {
      setPending(false);
    }
  };
  const refreshed = isoDate(channel.channel_last_refresh);
  const compact = view === 'table';
  const iconSize = useCoarsePointer() ? 'icon-lg' : 'icon-sm';
  const followed = channel.channel_followed === true;
  const profile = channelProfile(channel);
  const subscribe = (choice: PresetChoice) =>
    run(
      () => updateChannelSubscription(channel.channel_id, true, choice),
      'Subscription update failed',
    );
  const action = (
    <div
      className={
        compact
          ? 'flex flex-wrap justify-end gap-1'
          : 'flex w-full flex-wrap items-start justify-between gap-2'
      }
    >
      <Button
        variant="default"
        size={compact ? iconSize : 'default'}
        title={followed ? 'Unfollow' : 'Follow'}
        disabled={pending}
        onClick={() =>
          void run(() => updateChannelFollow(channel.channel_id, !followed), 'Follow update failed')
        }
        aria-label={`${followed ? 'Unfollow' : 'Follow'} ${channel.channel_name}`}
      >
        {followed ? <UserMinus aria-hidden="true" /> : <UserPlus aria-hidden="true" />}
        {!compact && (pending ? 'Saving…' : followed ? 'Unfollow' : 'Follow')}
      </Button>
      {admin &&
        profile.subscribable &&
        (channel.channel_subscribed ? (
          <Button
            variant="secondary"
            size={compact ? iconSize : 'default'}
            title="Unsubscribe"
            disabled={pending}
            onClick={() =>
              void run(
                () => updateChannelSubscription(channel.channel_id, false),
                'Subscription update failed',
              )
            }
            aria-label={`Unsubscribe from ${channel.channel_name}`}
          >
            <BellOff aria-hidden="true" />
            {!compact && (pending ? 'Saving…' : 'Unsubscribe')}
          </Button>
        ) : (
          <PresetMenu
            compact={compact}
            label={pending ? 'Saving…' : 'Subscribe'}
            icon={BellPlus}
            ariaLabel={`Subscribe to ${channel.channel_name}`}
            disabled={pending}
            onSelect={choice => void subscribe(choice)}
            admin
          />
        ))}
      {error && (
        <p className="w-full whitespace-normal text-sm text-destructive" role="alert">
          {error}
        </p>
      )}
    </div>
  );
  if (compact) return action;
  return (
    <CollectionItem
      compact={view !== 'grid'}
      media={
        <Link
          to={NewRoutes.Owner(channel.channel_id, channel.kind)}
          aria-label={`Open ${channel.channel_name}`}
        >
          <CollectionImage src={channel.channel_thumb_url} compact={view !== 'grid'} avatar />
        </Link>
      }
      title={
        <Link to={NewRoutes.Owner(channel.channel_id, channel.kind)} title={channel.channel_name}>
          {channel.channel_name}
        </Link>
      }
      metadata={
        <>
          <span>Last refreshed: {refreshed}</span>
          <SourceBadges item={channel} />
        </>
      }
      actions={action}
    />
  );
}
