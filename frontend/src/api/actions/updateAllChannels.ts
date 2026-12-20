import APIClient from '../../functions/APIClient';

export type FollowAllSummary = { count: number };
export type SubscribeAllSummary = {
  count: number;
  with_window: number;
  default_preset: 'archive_all' | 'keep_latest' | 'custom';
};

export const loadFollowAll = (filters = 'kind=channel') =>
  APIClient<FollowAllSummary>(`/api/channel/follow-all/?${filters}`);
export const followAllChannels = (filters = 'kind=channel') =>
  APIClient<FollowAllSummary>(`/api/channel/follow-all/?${filters}`, { method: 'POST' });

export const loadSubscribeAll = () =>
  APIClient<SubscribeAllSummary>('/api/channel/subscribe-all/?kind=channel');
export const subscribeAllChannels = () =>
  APIClient<SubscribeAllSummary>('/api/channel/subscribe-all/?kind=channel', { method: 'POST' });
