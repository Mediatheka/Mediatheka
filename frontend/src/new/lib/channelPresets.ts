// The presets the UI offers. The server keeps stored per-channel overrides and still accepts its
// legacy "custom" preset, but the UI sets download settings on the channel's settings page instead.
export type ChannelPreset = 'archive_all' | 'keep_latest';
export type PresetChoice = { preset: ChannelPreset; keep_latest?: number };

export const DEFAULT_KEEP_LATEST = 30;
export const PRESET_LABELS: Record<ChannelPreset, string> = {
  archive_all: 'Keep Everything',
  keep_latest: 'Keep Latest',
};

export function presetBody(choice?: PresetChoice) {
  if (!choice) return {};
  return choice.preset === 'keep_latest'
    ? { preset: choice.preset, keep_latest: choice.keep_latest ?? DEFAULT_KEEP_LATEST }
    : { preset: choice.preset };
}

// Approve and Subscribe menus offer the same choices.
export const MENU_CHOICES: { label: string; choice: PresetChoice }[] = [
  { label: PRESET_LABELS.archive_all, choice: { preset: 'archive_all' } },
  {
    label: `Keep Latest ${DEFAULT_KEEP_LATEST}`,
    choice: { preset: 'keep_latest', keep_latest: DEFAULT_KEEP_LATEST },
  },
];
