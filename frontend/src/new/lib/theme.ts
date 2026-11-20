export type Theme = 'system' | 'light' | 'dark';

export function readTheme(): Theme {
  try {
    // Read saved browser preferences from before the storage key changed.
    const value = localStorage.getItem('theme') ?? localStorage.getItem('ta-new-theme');
    return value === 'light' || value === 'dark' ? value : 'system';
  } catch {
    return 'system';
  }
}

export function saveTheme(theme: Theme) {
  try {
    localStorage.setItem('theme', theme);
  } catch {
    /* Storage may be disabled. */
  }
}

export function applyTheme(theme: Theme) {
  document.documentElement.classList.toggle(
    'dark',
    theme === 'dark' || (theme === 'system' && matchMedia('(prefers-color-scheme: dark)').matches),
  );
}
