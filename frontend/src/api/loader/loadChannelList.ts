import { PaginationType } from '../../components/Pagination';
import APIClient from '../../functions/APIClient';
import { ChannelType } from '../../pages/Channels';
import { ConfigType } from '../../pages/Home';

type ChannelsListResponse = {
  data: ChannelType[];
  paginate: PaginationType;
  config?: ConfigType;
};

export function channelFilters(
  kind: string,
  showSubscribed: boolean | null,
  followedOnly: boolean,
  source?: string,
  q?: string,
) {
  const searchParams = new URLSearchParams({ kind });

  if (q) searchParams.set('q', q);
  if (showSubscribed !== null) {
    searchParams.append('filter', showSubscribed ? 'subscribed' : 'unsubscribed');
  }
  if (followedOnly) searchParams.append('followed', 'true');
  if (source) searchParams.append('source', source);

  return searchParams;
}

const loadChannelList = async (
  page: number,
  showSubscribed: boolean | null,
  followedOnly = false,
  /** The sort, and the one source whose channels are listed (every source without it). */
  sorting?: { by: 'name' | 'videos' | 'refreshed'; order: 'asc' | 'desc'; source?: string },
  q?: string,
  kind: 'channel' | 'series' | 'channel,series' = 'channel',
) => {
  const searchParams = channelFilters(kind, showSubscribed, followedOnly, sorting?.source, q);
  if (page) searchParams.append('page', page.toString());
  if (sorting && (sorting.by !== 'name' || sorting.order !== 'asc')) {
    searchParams.set('sort', sorting.by);
    searchParams.set('order', sorting.order);
  }
  const endpoint = `/api/channel/${searchParams.toString() ? `?${searchParams.toString()}` : ''}`;

  return APIClient<ChannelsListResponse>(endpoint);
};

export default loadChannelList;
