import { duration as formatDuration } from '../videoMetadata';

export function duration(seconds: number): string {
  const formatted = formatDuration(seconds);
  return seconds >= 3600 && Number.isFinite(seconds)
    ? formatted
    : `0:${formatted.padStart(5, '0')}`;
}

export function videoTypeLabel(type: string): string | undefined {
  switch (type) {
    case 'shorts':
      return 'Short';
    case 'streams':
      return 'Stream';
    case 'videos':
      return 'Video';
  }
}
