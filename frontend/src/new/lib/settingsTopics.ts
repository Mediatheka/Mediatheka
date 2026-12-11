import NewRoutes from '../routes';

export const settingsTopics = [
  { slug: 'downloads', label: 'Downloads', manage: true },
  { slug: 'filter', label: 'Filter', manage: true },
  { slug: 'ignored', label: 'Ignored videos', manage: true },
  { slug: 'system', label: 'System', manage: false },
  { slug: 'info', label: 'System information', manage: false },
] as const;

export type SettingsTopic = (typeof settingsTopics)[number]['slug'];

/** The first topic the account may open. */
export function defaultSettingsPath(canManageApp: boolean): string {
  return NewRoutes.SettingsTopic(canManageApp ? 'downloads' : 'system');
}

// Former sections and topics, still reachable through old links.
const legacySections: Record<string, SettingsTopic> = {
  user: 'system',
  application: 'downloads',
  scheduling: 'downloads',
  subscriptions: 'downloads',
  actions: 'system',
  library: 'system',
};

export function legacySettingsPath(section: string): string | undefined {
  return Object.hasOwn(legacySections, section)
    ? NewRoutes.SettingsTopic(legacySections[section])
    : undefined;
}
