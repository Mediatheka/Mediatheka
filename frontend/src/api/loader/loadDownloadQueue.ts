import APIClient from '../../functions/APIClient';
import { DownloadResponseType } from '../../pages/Download';
import type { IgnoreReasonKey } from '../../new/lib/download';

type DownloadQueueQuery = {
  page?: number;
  channelId?: string | null;
  vid_type?: string | null;
  errorFilterFromUrl?: string | null;
  search?: string;
  /** Text anywhere in the title, or in the channel name when no channel is selected. */
  contains?: string;
  filter?: 'pending' | 'ignore';
  ignoreReason?: IgnoreReasonKey;
  /** One source's rows; every source without it. */
  source?: string;
};

const loadDownloadQueue = async ({
  page,
  channelId,
  vid_type,
  errorFilterFromUrl = null,
  search,
  contains,
  filter = 'pending',
  ignoreReason,
  source,
}: DownloadQueueQuery = {}) => {
  const searchParams = new URLSearchParams();

  if (page) searchParams.append('page', page.toString());
  // An empty ID is a channel of its own: rows that a lookup stored without one.
  if (channelId === '') searchParams.append('channel_unknown', 'true');
  else if (channelId) searchParams.append('channel', channelId);
  if (vid_type) searchParams.append('vid_type', vid_type);
  if (search) searchParams.append('q', encodeURIComponent(search));
  if (errorFilterFromUrl !== null) searchParams.append('error', errorFilterFromUrl);
  searchParams.append('filter', filter);
  if (ignoreReason) searchParams.append('ignore_reason', ignoreReason);
  if (contains) searchParams.append('search', contains);
  if (source) searchParams.append('source', source);

  const endpoint = `/api/download/${searchParams.toString() ? `?${searchParams.toString()}` : ''}`;

  return APIClient<DownloadResponseType>(endpoint);
};

export default loadDownloadQueue;
