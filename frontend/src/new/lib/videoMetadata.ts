export { duration } from '../videoMetadata';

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
