import { requestJson } from './settings';

export type Origins = { environment: string[]; stored: string[]; editable: boolean };

const PATH = '/api/appsettings/origins/';

export const loadOrigins = () => requestJson<Origins>(PATH);

export const saveOrigins = (origins: string[]) =>
  requestJson<Origins>(PATH, { method: 'PUT', body: JSON.stringify({ origins }) });

/**
 * The origin of an address as the server compares it, or null: http or https, no path, query or credentials.
 * A bare host gets https, the scheme a reverse proxy usually serves.
 */
export function originOf(value: string): string | null {
  const text = value.trim();
  if (!text) return null;
  let url: URL;
  try {
    url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(text) ? text : `https://${text}`);
  } catch {
    return null;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
  if (url.username || url.password || url.search || url.hash || url.pathname !== '/') return null;
  return url.origin;
}
