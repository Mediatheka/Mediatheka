import { create } from 'zustand';
import { applyTheme, readTheme, saveTheme, type Theme } from './theme';

export const useThemeStore = create<{ theme: Theme }>(() => ({ theme: readTheme() }));

export function chooseTheme(theme: Theme) {
  applyTheme(theme);
  saveTheme(theme);
  useThemeStore.setState({ theme });
}
