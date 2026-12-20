import { PaginationType } from '../../components/Pagination';
import APIClient from '../../functions/APIClient';
import { ChannelType } from '../../pages/Channels';
import { ConfigType } from '../../pages/Home';

type ChannelsListResponse = {
  data: ChannelType[];
  paginate: PaginationType;
  config?: ConfigType;
};

const loadChannelList = async (
  page: number,
  showSubscribed: boolean | null,
  followedOnly = false,
  /** The sort, and the one source whose channels are listed (every source without it). */
  sorting?: { by: 'name' | 'videos' | 'refreshed'; order: 'asc' | 'desc'; source?: string },
  q?: string,
) => {
  const searchParams = new URLSearchParams();

  if (q) searchParams.set('q', q);
  if (page) searchParams.append('page', page.toString());
  if (showSubscribed !== null) {
    searchParams.append('filter', showSubscribed ? 'subscribed' : 'unsubscribed');
  }
  if (followedOnly) searchParams.append('followed', 'true');
  if (sorting?.source) searchParams.append('source', sorting.source);

  if (sorting && (sorting.by !== 'name' || sorting.order !== 'asc')) {
    searchParams.set('sort', sorting.by);
    searchParams.set('order', sorting.order);
  }
  const endpoint = `/api/channel/${searchParams.toString() ? `?${searchParams.toString()}` : ''}`;

  return APIClient<ChannelsListResponse>(endpoint);
};

export default loadChannelList;
