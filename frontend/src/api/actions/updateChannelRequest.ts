import APIClient from '../../functions/APIClient';
import { presetBody, type PresetChoice } from '../../new/lib/channelPresets';
import type { ChannelRequestItem } from '../loader/loadChannelRequests';

export type ChannelRequestResult = {
  result: 'created' | 'merged' | 'indexed';
  channel_id: string | null;
  request: ChannelRequestItem | null;
};

export const createChannelRequest = async (url: string) => {
  return APIClient<ChannelRequestResult>('/api/channel/request/', {
    method: 'POST',
    body: { url },
  });
};

export const decideChannelRequest = async (
  id: number,
  approve: boolean,
  reason = '',
  choice?: PresetChoice,
) => {
  return APIClient<ChannelRequestItem>(
    `/api/channel/request/${id}/${approve ? 'approve' : 'reject'}/`,
    { method: 'POST', body: { reason, ...(approve ? presetBody(choice) : {}) } },
  );
};
