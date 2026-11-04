import APIClient from '../../functions/APIClient';
import { presetBody, type PresetChoice } from '../../new/lib/channelPresets';

// Applies a preset to an already subscribed channel, leaving the subscription unchanged.
const applyChannelPreset = async (channelId: string, choice: PresetChoice) => {
  return APIClient(`/api/channel/${channelId}/`, {
    method: 'POST',
    body: presetBody(choice),
  });
};

export default applyChannelPreset;
