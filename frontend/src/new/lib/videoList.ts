import type { VideoType } from '../../pages/Home';
import loadVideoListByFilter from '../../api/loader/loadVideoListByPage';
import { assertResponse } from '../videoMetadata';

/** One page of videos for a filter; a failed or malformed answer throws. */
export async function loadVideos(filter: Parameters<typeof loadVideoListByFilter>[0]) {
  const response = await loadVideoListByFilter(filter);
  assertResponse(response);
  const data = response.data;
  if (Array.isArray(data)) return { items: data as VideoType[] };
  if (!Array.isArray(data?.data)) throw new Error('Invalid video list response');
  return { items: data.data, pagination: data.paginate };
}
