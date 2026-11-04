import APIClient from '../../functions/APIClient';
import { presetBody, type PresetChoice } from '../../new/lib/channelPresets';

const updateChannelSubscription = async (
  channelId: string,
  status: boolean,
  choice?: PresetChoice,
) => {
  return APIClient(`/api/channel/${channelId}/`, {
    method: 'POST',
    body: { channel_subscribed: status, ...presetBody(choice) },
  });
};

export default updateChannelSubscription;
