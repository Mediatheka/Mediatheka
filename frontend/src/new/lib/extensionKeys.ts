import { objectData, requestJson } from './settings';

const PATH = '/api/user/extension-key/';

/** A browser extension's own key to this account; the server never shows the key itself again. */
export type ExtensionKey = { id: number; name: string; created: string; last_used: string | null };

function extensionKey(value: unknown): ExtensionKey {
  const key = objectData(value);
  if (
    !Number.isSafeInteger(key.id) ||
    typeof key.name !== 'string' ||
    typeof key.created !== 'string' ||
    (key.last_used !== null && typeof key.last_used !== 'string')
  )
    throw new Error('Server returned an invalid connected browser. Reload to retry.');
  return key as ExtensionKey;
}

export async function loadExtensionKeys(): Promise<ExtensionKey[]> {
  const { data } = objectData(await requestJson(PATH));
  if (!Array.isArray(data))
    throw new Error('Server returned an invalid list of connected browsers. Reload to retry.');
  return data.map(extensionKey);
}

export const revokeExtensionKey = (id: number) =>
  requestJson(`${PATH}${id}/`, { method: 'DELETE' });
