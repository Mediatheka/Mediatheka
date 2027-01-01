import APIClient from '../../functions/APIClient';

export type RetentionType = 'videos' | 'shorts';

export type RetentionPreview = {
  keep_latest: number | null;
  /** Media files a window deletes at once. */
  delete_count: number;
  /** Videos a window removes whose media file is already missing. */
  missing_count: number;
  /** Binds the save to exactly the counted videos; null for Keep everything. */
  confirmation: string | null;
  /** Missing regular videos Keep everything queues; null for a window. */
  queue_count: number | null;
  /** Pending downloads the window would take off the queue. */
  queued_count: number;
};

export type RetentionResult = {
  keep_latest: number | null;
  /** Media files actually removed. */
  deleted: number;
  /** Videos removed from the archive. */
  removed: number;
  dequeued: number;
  /** Files that could not be deleted after the save; the filesystem rescan lists them. */
  failed: number;
};

// What saving a Keep videos choice would do; null keeps everything.
export const previewChannelRetention = async (
  channelId: string,
  keepLatest: number | null,
  type: RetentionType = 'videos',
) =>
  APIClient<RetentionPreview>(
    `/api/channel/${channelId}/retention/?keep_latest=${keepLatest ?? ''}&type=${type}`,
  );

// Saves the choice; a window deletes the videos its preview counted, or the server refuses when
// they are no longer exactly those.
export const saveChannelRetention = async (
  channelId: string,
  keepLatest: number | null,
  confirmation: string | null,
  type: RetentionType = 'videos',
) =>
  APIClient<RetentionResult>(`/api/channel/${channelId}/retention/`, {
    method: 'POST',
    body:
      keepLatest === null
        ? { type, keep_latest: null }
        : { type, keep_latest: keepLatest, confirmation },
  });
