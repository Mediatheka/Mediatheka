import { useSearchParams } from 'react-router-dom';

export const channelSorts = [
  ['name', 'Name', 'asc'],
  ['videos', 'Video count', 'desc'],
  ['refreshed', 'Last refreshed', 'desc'],
] as const;
export const playlistSorts = [...channelSorts, ['channel', 'Channel', 'asc']] as const;
export const videoSorts = [
  ['published', 'Published', 'desc'],
  ['downloaded', 'Downloaded', 'desc'],
  ['duration', 'Duration', 'desc'],
  ['mediasize', 'File size', 'desc'],
  ['height', 'Resolution', 'desc'],
] as const;
export const playlistVideoSorts = [
  ['position', 'Playlist order', null],
  ['title', 'Title', 'asc'],
  ...videoSorts,
] as const;
export const bookSorts = [
  ['recent', 'Date added', 'desc'],
  ['title', 'Title', 'asc'],
  ['author', 'Author', 'asc'],
  ['length', 'Length', 'desc'],
  ['progress', 'Progress', 'desc'],
] as const;
export const searchSorts = [
  ['relevance', 'Relevance', null],
  ['title', 'Title', 'asc'],
] as const;

type Direction = 'asc' | 'desc';
type Option<T> = readonly [T, string, Direction | null];

// A null direction preserves the source's sequence (playlist order or relevance).
export function usePageSort<T extends string>(options: readonly Option<T>[]) {
  const [params, setParams] = useSearchParams();
  const [by, label, defaultOrder] =
    options.find(([key]) => key === params.get('sort')) ?? options[0];
  const requested = params.get('order');
  const order =
    defaultOrder && params.get('sort') === by && (requested === 'asc' || requested === 'desc')
      ? requested
      : (defaultOrder ?? 'asc');
  const update = (key: string, direction?: Direction) => {
    const next = new URLSearchParams(params);
    next.delete('page');
    if (key === options[0][0] && !direction) next.delete('sort');
    else next.set('sort', key);
    if (direction) next.set('order', direction);
    else next.delete('order');
    setParams(next);
  };
  return {
    options,
    by,
    label,
    order,
    defaultOrder,
    setBy: (key: string) => update(key),
    toggle: defaultOrder ? () => update(by, order === 'asc' ? 'desc' : 'asc') : undefined,
  };
}
