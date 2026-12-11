import { useState } from 'react';
import APIClient from '../../functions/APIClient';

/** Cooperative Stop for one task at a time; the server refuses kill. */
export function useTaskStop() {
  const [stopping, setStopping] = useState<string>();
  const [error, setError] = useState('');
  const stop = async (id: string) => {
    if (stopping) return;
    setStopping(id);
    setError('');
    try {
      const response = await APIClient(`/api/task/by-id/${encodeURIComponent(id)}/`, {
        method: 'POST',
        body: { command: 'stop' },
      });
      if (response.error || response.status < 200 || response.status >= 300)
        throw new Error(response.error?.error ?? `Request failed (${response.status})`);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : 'Could not stop task');
    } finally {
      setStopping(undefined);
    }
  };
  return { error, stopping, stop };
}
