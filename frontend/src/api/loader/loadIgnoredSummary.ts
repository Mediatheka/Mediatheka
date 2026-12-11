import APIClient from '../../functions/APIClient';
import type { IgnoredSummary } from '../../new/lib/download';

/**
 * The ignored download queue entries counted by reason; with a channel ID only that channel's, and with an
 * empty one only the entries stored without a channel. A search counts only the entries it finds.
 */
const loadIgnoredSummary = async (channelId?: string, search?: string) => {
  const params = new URLSearchParams();
  if (channelId === '') params.append('channel_unknown', 'true');
  else if (channelId) params.append('channel', channelId);
  if (search) params.append('search', search);
  return APIClient<IgnoredSummary>(`/api/download/ignored/${params.size ? `?${params}` : ''}`);
};

export default loadIgnoredSummary;
