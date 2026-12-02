import APIClient from '../../functions/APIClient';

export type FollowAllSummary = { count: number };
export type SubscribeAllSummary = {
  count: number;
  with_window: number;
  default_preset: 'archive_all' | 'keep_latest' | 'custom';
};

export const loadFollowAll = () => APIClient<FollowAllSummary>('/api/channel/follow-all/');
export const followAllChannels = () =>
  APIClient<FollowAllSummary>('/api/channel/follow-all/', { method: 'POST' });

export const loadSubscribeAll = () => APIClient<SubscribeAllSummary>('/api/channel/subscribe-all/');
export const subscribeAllChannels = () =>
  APIClient<SubscribeAllSummary>('/api/channel/subscribe-all/', { method: 'POST' });
