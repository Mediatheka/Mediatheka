import { useCallback, useEffect, useState } from 'react';
import { busy, loadContinue, loadLibrary, type BookSummary, type Library } from './audiobooks';
import { settingsError } from './settings';

const POLL_MS = 5000;

/**
 * The audiobook library, once the feature is confirmed on. While a book downloads it is read again, 5 s after the
 * last answer settled: a slow answer is waited for, never cut off by the next poll. Each change of listened, a
 * count of saved progress, reads it again too, so progress and Continue listening follow the player.
 */
export function useLibrary(enabled: boolean | undefined, listened = 0) {
  const [library, setLibrary] = useState<Library>();
  const [continuing, setContinuing] = useState<BookSummary[]>([]);
  const [error, setError] = useState('');
  const [revision, setRevision] = useState(0);
  // The revision whose request has answered (or failed).
  const [settled, setSettled] = useState(-1);
  const reload = useCallback(() => setRevision(value => value + 1), []);
  useEffect(() => {
    // Only a confirmed switch loads books: an unknown state may be off.
    if (enabled !== true) return;
    const controller = new AbortController();
    Promise.all([loadLibrary(controller.signal), loadContinue(controller.signal)])
      .then(([value, started]) => {
        if (controller.signal.aborted) return;
        setLibrary(value);
        setContinuing(started);
        setError('');
      })
      .catch(caught => {
        if (!controller.signal.aborted) setError(settingsError(caught));
      })
      .finally(() => {
        if (!controller.signal.aborted) setSettled(revision);
      });
    return () => controller.abort();
  }, [revision, enabled, listened]);
  const downloading = library?.books.some(busy) ?? false;
  useEffect(() => {
    if (!downloading || settled !== revision) return;
    const timer = setTimeout(reload, POLL_MS);
    return () => clearTimeout(timer);
  }, [downloading, settled, revision, reload]);
  return { library, continuing, error, reload };
}
