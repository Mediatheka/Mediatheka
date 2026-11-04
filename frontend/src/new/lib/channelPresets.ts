export type ChannelPreset = 'archive_all' | 'keep_latest' | 'custom';
export type PresetChoice = { preset: ChannelPreset; keep_latest?: number };

export const DEFAULT_KEEP_LATEST = 30;
export const PRESET_LABELS: Record<ChannelPreset, string> = {
  archive_all: 'Archive all',
  keep_latest: 'Keep latest',
  custom: 'Custom',
};

// Mirrors backend channel.src.presets.derive_preset: the preset is implied by the stored
// overrides, so nothing extra is persisted.
export function derivePreset(overrides: Record<string, unknown> | undefined): {
  preset: ChannelPreset;
  keepLatest: number | null;
} {
  const stored = overrides ?? {};
  const window = typeof stored.rolling_window_size === 'number' ? stored.rolling_window_size : null;
  if (Object.keys(stored).some(key => key !== 'rolling_window_size' && stored[key] != null))
    return { preset: 'custom', keepLatest: window };
  return window === null
    ? { preset: 'archive_all', keepLatest: null }
    : { preset: 'keep_latest', keepLatest: window };
}

export function presetBody(choice?: PresetChoice) {
  if (!choice) return {};
  return choice.preset === 'keep_latest'
    ? { preset: choice.preset, keep_latest: choice.keep_latest ?? DEFAULT_KEEP_LATEST }
    : { preset: choice.preset };
}

// Approve and Subscribe menus offer the same three choices.
export const MENU_CHOICES: { label: string; choice: PresetChoice }[] = [
  { label: 'Archive all', choice: { preset: 'archive_all' } },
  {
    label: `Keep latest ${DEFAULT_KEEP_LATEST}`,
    choice: { preset: 'keep_latest', keep_latest: DEFAULT_KEEP_LATEST },
  },
  { label: 'Custom', choice: { preset: 'custom' } },
];
