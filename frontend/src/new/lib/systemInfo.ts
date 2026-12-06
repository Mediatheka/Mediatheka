import { validateStats, type StatRecord, type StatValue } from './settingsStats';

export type InfoStats = {
  video: StatRecord;
  channel: StatRecord;
  playlist: StatRecord;
  download: StatRecord;
  history: StatRecord[];
  channels: { total: number; rows: StatRecord[] };
};

function record(item: StatValue | undefined, keys: string[], numeric: string[] = []) {
  if (!item || Array.isArray(item) || typeof item !== 'object' || keys.some(key => !(key in item)))
    throw new Error('Statistics response is missing required fields.');
  if (numeric.some(key => typeof item[key] !== 'number'))
    throw new Error('Invalid numeric statistics.');
  return item;
}

const media = ['doc_count', 'media_size', 'duration'];

/** Checks every statistics response the System information page reads. */
export function validateInfo(
  raw: Record<keyof Omit<InfoStats, 'channels'> | 'channels', unknown>,
): InfoStats {
  const video = record(validateStats(raw.video), ['duration_str'], media);
  for (const key of ['type_videos', 'type_shorts', 'type_streams', 'active_true', 'active_false'])
    record(video[key], ['duration_str'], media);
  const collection = [
    'doc_count',
    'active_true',
    'active_false',
    'subscribed_true',
    'subscribed_false',
  ];
  const channel = record(validateStats(raw.channel), collection, collection);
  const playlist = record(validateStats(raw.playlist), collection, collection);
  const download = record(validateStats(raw.download), [], ['pending', 'ignore']);
  const history = validateStats(raw.history);
  if (!Array.isArray(history)) throw new Error('Invalid additions statistics.');
  for (const item of history) {
    const row = record(item, ['date'], ['count', 'media_size']);
    if (typeof row.date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(row.date))
      throw new Error('Invalid additions date.');
  }
  const biggest = record(validateStats(raw.channels), ['data'], ['total']);
  if (!Array.isArray(biggest.data)) throw new Error('Invalid channel statistics.');
  for (const item of biggest.data) record(item, ['id', 'name', 'duration_str'], media);
  return {
    video,
    channel,
    playlist,
    download,
    history: history as StatRecord[],
    channels: { total: Number(biggest.total), rows: biggest.data as StatRecord[] },
  };
}

/** Bar length as a share of the largest value shown, in percent. */
export function barShare(value: number, values: number[]): number {
  const max = Math.max(0, ...values);
  return max > 0 ? Math.round((Math.max(0, value) / max) * 1000) / 10 : 0;
}
