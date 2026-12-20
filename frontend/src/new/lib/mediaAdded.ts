import { useEffect } from 'react';

type Addition = 'video' | 'channels' | 'playlists' | 'audiobook';
type Listener = (kind: Addition) => void;
const listeners = new Set<Listener>();

export function mediaAdded(kind: Addition) {
  for (const listener of listeners) listener(kind);
}

export function useMediaAdded(listener: Listener) {
  useEffect(() => {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  }, [listener]);
}
