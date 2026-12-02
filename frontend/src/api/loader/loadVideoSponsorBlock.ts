import getApiUrl from '../../configuration/getApiUrl';
import getFetchCredentials from '../../configuration/getFetchCredentials';

export type SponsorBlockType = {
  has_unlocked: boolean;
  segments: { actionType: 'skip' | 'none'; segment: [number, number] }[];
};

function isSponsorBlock(value: unknown): value is SponsorBlockType {
  return (
    typeof value === 'object' &&
    value !== null &&
    'has_unlocked' in value &&
    typeof value.has_unlocked === 'boolean' &&
    'segments' in value &&
    Array.isArray(value.segments) &&
    value.segments.every(
      entry =>
        (entry?.actionType === 'skip' || entry?.actionType === 'none') &&
        Array.isArray(entry.segment) &&
        entry.segment.length === 2 &&
        entry.segment.every(Number.isFinite) &&
        entry.segment[0] >= 0 &&
        entry.segment[1] > entry.segment[0],
    )
  );
}

export default async function loadVideoSponsorBlock(
  youtubeId: string,
  signal: AbortSignal,
): Promise<SponsorBlockType | undefined> {
  // Optional playback data must not trigger the shared client's login redirect.
  const response = await fetch(
    `${getApiUrl()}/api/video/${encodeURIComponent(youtubeId)}/sponsorblock/`,
    { credentials: getFetchCredentials(), signal },
  );
  if (response.status !== 200) return;
  const data: unknown = await response.json();
  if (isSponsorBlock(data)) return data;
}
