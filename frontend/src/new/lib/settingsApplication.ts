import APIClient from '../../functions/APIClient';
import type { AppSettingsConfigType } from '../../api/loader/loadAppsettingsConfig';
import type { CookieStateType } from '../../api/loader/loadCookie';
import { useAppSettingsStore } from '../../stores/AppSettingsStore';
import { isCustomTheme } from './customTheme';

type ApiResponse<T> = { status: number; data?: T; error?: { error?: string } };
/** @public Loaded by new-settings-application.mjs through VM. */
export function requireData<T>(response: ApiResponse<T>, name: string): T {
  if (
    response.status < 200 ||
    response.status >= 300 ||
    response.error ||
    response.data === undefined
  )
    throw new Error(response.error?.error || `${name} request failed (${response.status})`);
  return response.data;
}
function record(value: unknown, name: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new Error(`Invalid ${name} response.`);
  return value as Record<string, unknown>;
}
// Names the field so a report pinpoints it, inside a sentence a reader can act on.
function invalidSetting(field: string) {
  return new Error(`The server returned invalid settings (${field}). Reload to retry.`);
}
function nullableNumber(value: unknown) {
  return value === null || (typeof value === 'number' && Number.isFinite(value));
}
/** @public Loaded by new-settings-application.mjs through VM. */
export function validateAppSettings(value: unknown): AppSettingsConfigType {
  const root = record(value, 'application settings');
  const subscriptions = record(root.subscriptions, 'subscriptions');
  const downloads = record(root.downloads, 'downloads');
  const application = record(root.application, 'application');
  for (const key of ['channel_size', 'live_channel_size', 'shorts_channel_size'])
    if (!nullableNumber(subscriptions[key])) throw invalidSetting(`subscriptions.${key}`);
  if (typeof subscriptions.auto_start !== 'boolean')
    throw invalidSetting('subscriptions.auto_start');
  if (
    subscriptions.podcast_detection !== undefined &&
    typeof subscriptions.podcast_detection !== 'boolean'
  )
    throw invalidSetting('subscriptions.podcast_detection');
  if (!['archive_all', 'keep_latest', 'custom'].includes(String(subscriptions.default_preset)))
    throw invalidSetting('subscriptions.default_preset');
  if (
    typeof subscriptions.default_keep_latest !== 'number' ||
    !Number.isSafeInteger(subscriptions.default_keep_latest) ||
    subscriptions.default_keep_latest < 1
  )
    throw invalidSetting('subscriptions.default_keep_latest');
  for (const key of ['limit_speed', 'sleep_interval', 'throttledratelimit'])
    if (!nullableNumber(downloads[key])) throw invalidSetting(`downloads.${key}`);
  for (const key of ['format', 'format_sort', 'subtitle', 'subtitle_source', 'pot_provider_url'])
    if (downloads[key] !== null && typeof downloads[key] !== 'string')
      throw invalidSetting(`downloads.${key}`);
  if (downloads.title_filter != null && typeof downloads.title_filter !== 'string')
    throw invalidSetting('downloads.title_filter');
  for (const key of ['subtitle_index', 'cookie_import', 'integrate_sponsorblock'])
    if (typeof downloads[key] !== 'boolean') throw invalidSetting(`downloads.${key}`);
  if (application.custom_theme !== undefined && !isCustomTheme(application.custom_theme))
    throw invalidSetting('application.custom_theme');
  return value as AppSettingsConfigType;
}
/** @public Loaded by new-settings-application.mjs through VM. */
export function validateCookie(value: unknown): CookieStateType {
  const cookie = record(value, 'cookie');
  if (
    typeof cookie.cookie_enabled !== 'boolean' ||
    (cookie.validated_str !== undefined && typeof cookie.validated_str !== 'string') ||
    (cookie.validated !== undefined &&
      (typeof cookie.validated !== 'number' || !Number.isFinite(cookie.validated)))
  )
    throw new Error('Invalid cookie status.');
  return cookie as unknown as CookieStateType;
}
export function isoDateTime(value: string | number): string {
  let date: Date;
  if (typeof value === 'number')
    date = new Date(Math.abs(value) < 100_000_000_000 ? value * 1000 : value);
  else if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})$/.test(value))
    date = new Date(value);
  else return 'Unknown';
  if (!Number.isFinite(date.getTime())) return 'Unknown';
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')} ${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`;
}
type SettingsGroupName = 'subscriptions' | 'downloads' | 'application';
let settingsQueue: Promise<unknown> = Promise.resolve();
// Every response carries the whole configuration. One request at a time keeps an older
// response from replacing a newer value in the store.
function inOrder<T>(action: () => Promise<T>): Promise<T> {
  const result = settingsQueue.then(action, action);
  settingsQueue = result.catch(() => undefined);
  return result;
}
export function loadApplicationSettings(): Promise<AppSettingsConfigType> {
  return inOrder(async () => {
    const response = await APIClient<unknown>('/api/appsettings/config/');
    const config = validateAppSettings(requireData(response, 'Application settings'));
    useAppSettingsStore.getState().setAppSettingsConfig(config);
    return config;
  });
}
export async function loadApiToken(): Promise<string> {
  const response = await APIClient<unknown>('/api/appsettings/token/');
  const tokenData = record(requireData(response, 'API token'), 'API token');
  if (typeof tokenData.token !== 'string' || tokenData.token.length === 0)
    throw new Error('Invalid API token response.');
  return tokenData.token;
}
export async function loadCookieState(): Promise<CookieStateType> {
  const response = await APIClient<unknown>('/api/appsettings/cookie/');
  return validateCookie(requireData(response, 'Cookie status'));
}
export function saveApplicationSetting(
  group: SettingsGroupName,
  key: string,
  value: string | boolean | number | null,
): Promise<void> {
  return inOrder(async () => {
    const response = await APIClient('/api/appsettings/config/', {
      method: 'POST',
      body: { [group]: { [key]: value } },
    });
    const config = validateAppSettings(requireData(response, 'Save'));
    useAppSettingsStore.getState().setAppSettingsConfig(config);
  });
}
