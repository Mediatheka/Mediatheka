import APIClient from '../../functions/APIClient';
import { assertResponse, errorMessage } from '../../new/videoMetadata';

// Each request carries the exact pattern and titles from the same confirmation dialog.
const APPLY_BATCH = 1000;

function validCount(value: unknown, limit: number): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= limit;
}

const applyChannelTitleFilter = async (
  channelId: string,
  pattern: string,
  videos: { id: string; title: string }[],
): Promise<{ deleted: number; error?: string }> => {
  let deleted = 0;
  for (let start = 0; start < videos.length; start += APPLY_BATCH) {
    const batch = videos.slice(start, start + APPLY_BATCH);
    let status: number | undefined;
    try {
      const response = await APIClient<{ deleted: number }>(
        `/api/channel/${channelId}/title-filter/apply/`,
        {
          method: 'POST',
          body: { pattern, videos: batch },
        },
      );
      status = response.status;
      const failure = response.error;
      if (
        status === 500 &&
        failure &&
        'deleted' in failure &&
        'stopped_at' in failure &&
        validCount(
          failure.deleted,
          batch.findIndex(video => video.id === failure.stopped_at),
        )
      ) {
        return { deleted: deleted + failure.deleted, error: failure.error };
      }
      assertResponse(response);
      const count = response.data?.deleted;
      if (!validCount(count, batch.length))
        throw new Error('Invalid deletion count from the server.');
      deleted += count;
    } catch (caught) {
      // The API client throws for malformed requests and returns other HTTP failures.
      if (
        caught &&
        typeof caught === 'object' &&
        'status' in caught &&
        typeof caught.status === 'number'
      )
        status = caught.status;
      const reason = errorMessage(caught, 'Could not apply the filter.');
      const rejected = status !== undefined && [400, 401, 403, 404].includes(status);
      return {
        deleted,
        error: rejected ? reason : `${reason} The outcome of this batch is unknown.`,
      };
    }
  }
  return { deleted };
};

export default applyChannelTitleFilter;
