import APIClient from '../../functions/APIClient';

export type ChannelRequestItem = {
  id: number;
  url: string;
  channel_id: string | null;
  status: 'pending' | 'approved' | 'rejected';
  reason: string;
  created_at: string;
  decided_at: string | null;
  // admin list only
  requested_by?: string;
  requesters?: number;
};

export type ChannelRequestList = { data: ChannelRequestItem[] };

export const loadChannelRequests = async () => {
  return APIClient<ChannelRequestList>('/api/channel/request/');
};

export const loadPendingChannelRequests = async () => {
  return APIClient<ChannelRequestList>('/api/channel/request/pending/');
};
