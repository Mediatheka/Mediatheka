import { useEffect, useState } from 'react';

/** A typed value once it has rested, so each keystroke does not start a request. */
export function useSettled(value: string, delay = 220): string {
  const [settled, setSettled] = useState(value);
  useEffect(() => {
    const timer = window.setTimeout(() => setSettled(value), delay);
    return () => window.clearTimeout(timer);
  }, [value, delay]);
  return settled;
}
