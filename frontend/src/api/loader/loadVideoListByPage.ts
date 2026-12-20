import { ConfigType, VideoType } from '../../pages/Home';
import { PaginationType } from '../../components/Pagination';
import APIClient from '../../functions/APIClient';

type VideoListByFilterResponseType = {
  data?: VideoType[];
  config?: ConfigType;
  paginate?: PaginationType;
};

export type SortByType = 'published' | 'downloaded' | 'duration' | 'mediasize' | 'width' | 'height';

export type SortOrderType = 'asc' | 'desc';
export const SortOrderEnum = {
  Asc: 'asc',
  Desc: 'desc',
};

export type VideoTypes = 'videos' | 'streams' | 'shorts';

type WatchTypes = 'watched' | 'unwatched' | 'continue' | null;
type FilterType = {
  page?: number;
  playlist?: string;
  channel?: string;
  watch?: WatchTypes;
  sort?: SortByType | 'season';
  kind?: 'video' | 'film' | 'episode';
  playlistSort?: SortByType | 'title' | 'position';
  q?: string;
  status?: string;
  order?: SortOrderType;
  type?: string;
  channelTypesOnly?: boolean;
  height?: string;
  /** One source's videos; every source without it. */
  source?: string;
};

const loadVideoListByFilter = async (filter: FilterType) => {
  const searchParams = new URLSearchParams({ pagination: 'full' });

  if (filter.playlist) {
    searchParams.append('playlist', filter.playlist);
    if (filter.playlistSort) searchParams.append('playlist_sort', filter.playlistSort);
  } else if (filter.channel) {
    searchParams.append('channel', filter.channel);
  }

  if (filter.kind) searchParams.set('kind', filter.kind);
  if (filter.q) searchParams.set('q', filter.q);
  if (filter.status) searchParams.set('status', filter.status);
  if (filter.page) searchParams.append('page', filter.page.toString());
  if (filter.watch) searchParams.append('watch', filter.watch);
  if (filter.sort) searchParams.append('sort', filter.sort);
  if (filter.order) searchParams.append('order', filter.order);
  if (filter.type) searchParams.append('type', filter.type);
  if (filter.type && filter.channelTypesOnly) searchParams.set('type_scope', 'channel');
  if (filter.height) searchParams.append('height', filter.height.toString());
  if (filter.source) searchParams.append('source', filter.source);

  const endpoint = `/api/video/${searchParams.toString() ? `?${searchParams.toString()}` : ''}`;
  return APIClient<VideoListByFilterResponseType>(endpoint);
};

export default loadVideoListByFilter;
