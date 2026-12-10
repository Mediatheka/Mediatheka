import APIClient from '../../functions/APIClient';
import type { IgnoredSummary } from '../../new/lib/download';

/**
 * The ignored download queue entries by reason and channel; with a channel ID only that channel's, and with an
 * empty one only the entries stored without a channel.
 */
const loadIgnoredSummary = async (channelId?: string) =>
  APIClient<IgnoredSummary>(
    `/api/download/ignored/${
      channelId === undefined
        ? ''
        : channelId === ''
          ? '?channel_unknown=true'
          : `?channel=${encodeURIComponent(channelId)}`
    }`,
  );

export default loadIgnoredSummary;
