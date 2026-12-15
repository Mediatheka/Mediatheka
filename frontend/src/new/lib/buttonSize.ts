import { useSyncExternalStore } from 'react';

function mediaQuery(query: string) {
  const media = globalThis.matchMedia?.(query);
  const subscribe = (notify: () => void) => {
    media?.addEventListener('change', notify);
    return () => media?.removeEventListener('change', notify);
  };
  const matches = () => media?.matches ?? false;
  return function useMatches() {
    return useSyncExternalStore(subscribe, matches, () => false);
  };
}

export const useMobile = mediaQuery('(width < 40rem)');
export const useCoarsePointer = mediaQuery('(pointer: coarse)');
