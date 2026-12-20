import NewRoutes from '../routes';

export const settingsTopics = [
  { slug: 'general', label: 'General', manage: false },
  { slug: 'video', label: 'Video', manage: true },
  { slug: 'audio', label: 'Audio', manage: true },
  { slug: 'sources', label: 'Sources', manage: true },
  { slug: 'filters', label: 'Filters', manage: true },
  { slug: 'system', label: 'System', manage: true },
  { slug: 'info', label: 'System Information', manage: false },
] as const;

export type SettingsTopic = (typeof settingsTopics)[number]['slug'];

export function defaultSettingsPath(): string {
  return NewRoutes.SettingsTopic('general');
}

export const ignoredSettingsPath = NewRoutes.SettingsTopic('filters') + 'ignored/';

export const audioAnchors = {
  podcastDetection: 'podcast-detection',
  audiobooks: 'audiobooks',
  url: 'abs-url',
  key: 'abs-key',
  library: 'abs-library',
};

const legacySections: Record<string, SettingsTopic> = {
  user: 'general',
  application: 'video',
  scheduling: 'sources',
  subscriptions: 'video',
  actions: 'system',
  library: 'system',
  downloads: 'video',
  filter: 'filters',
};

export function legacySettingsPath(section: string): string | undefined {
  if (section === 'ignored') return ignoredSettingsPath;
  return Object.hasOwn(legacySections, section)
    ? NewRoutes.SettingsTopic(legacySections[section])
    : undefined;
}
