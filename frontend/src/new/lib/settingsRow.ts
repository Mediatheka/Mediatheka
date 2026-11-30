import { useCallback, useEffect, useRef, useState } from 'react';
import { create } from 'zustand';
import { settingsError } from './settings';

/** Failures of saves whose row is gone, for example after switching topics. */
export const useSettingsNotice = create<{ message: string }>(() => ({ message: '' }));

export type RowState = { phase: 'idle' | 'saving' | 'saved' | 'error'; message: string };
export type RowSave = {
  state: RowState;
  run: (action: () => Promise<unknown>, done?: string) => Promise<boolean>;
  fail: (message: string) => void;
  clear: () => void;
};

const idle: RowState = { phase: 'idle', message: '' };

export function useRowSave(label: string): RowSave {
  const [state, setState] = useState<RowState>(idle);
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const run = useCallback(
    async (action: () => Promise<unknown>, done = '') => {
      setState({ phase: 'saving', message: '' });
      try {
        await action();
        if (mounted.current) setState({ phase: 'saved', message: done });
        return true;
      } catch (caught) {
        const message = settingsError(caught);
        if (mounted.current) setState({ phase: 'error', message });
        else useSettingsNotice.setState({ message: `${label}: ${message}` });
        return false;
      }
    },
    [label],
  );
  const fail = useCallback((message: string) => setState({ phase: 'error', message }), []);
  const clear = useCallback(() => setState(idle), []);
  return { state, run, fail, clear };
}
