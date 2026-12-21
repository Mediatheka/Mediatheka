import APIClient from '../../functions/APIClient';
import { presetBody, type PresetChoice } from '../../new/lib/channelPresets';
import type { VideoType } from '../../pages/Home';

function postSubscription(channelId: string, subscribed: boolean, settings: object) {
  return APIClient(`/api/channel/${channelId}/`, {
    method: 'POST',
    body: { channel_subscribed: subscribed, ...settings },
  });
}

export default function updateChannelSubscription(
  channelId: string,
  status: boolean,
  choice?: PresetChoice,
) {
  return postSubscription(channelId, status, presetBody(choice));
}

export function toggleVideoSubscription({ channel, source, variant }: VideoType) {
  const subscribe = !channel.channel_subscribed;
  const selectOriginal =
    subscribe &&
    source === 'ard' &&
    variant === 'original_version' &&
    !channel.channel_overwrites?.subscriptions_variants;
  return postSubscription(
    channel.channel_id,
    subscribe,
    selectOriginal ? { channel_overwrites: { subscriptions_variants: [variant] } } : {},
  );
}
