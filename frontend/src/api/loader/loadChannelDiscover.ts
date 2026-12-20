import { PaginationType } from '../../components/Pagination';
import APIClient from '../../functions/APIClient';

export type ChannelDiscoverItem = {
  channel_id: string;
  channel_name: string;
  channel_thumb_url?: string | null;
  channel_followed: boolean;
};

type ChannelDiscoverResponse = {
  data: ChannelDiscoverItem[];
  paginate: PaginationType;
};

const loadChannelDiscover = async (page: number) => {
  return APIClient<ChannelDiscoverResponse>(`/api/channel/discover/?kind=channel&page=${page}`);
};

export default loadChannelDiscover;
