import { useEffect, useState } from 'react';
import { useAppSettingsStore } from '../../stores/AppSettingsStore';
import { settingsError } from './settings';
import { loadApplicationSettings } from './settingsApplication';

/** Current application settings, read again from the server when a topic opens. */
export function useApplicationSettings() {
  const stored = useAppSettingsStore(state => state.appSettingsConfig);
  const [attempt, setAttempt] = useState(0);
  const [loaded, setLoaded] = useState(false);
  const [error, setError] = useState('');
  useEffect(() => {
    let active = true;
    loadApplicationSettings()
      .then(() => {
        if (!active) return;
        setLoaded(true);
        setError('');
      })
      .catch(caught => {
        if (active) setError(settingsError(caught));
      });
    return () => {
      active = false;
    };
  }, [attempt]);
  return {
    settings: loaded ? stored : undefined,
    error,
    retry: () => setAttempt(value => value + 1),
  };
}
