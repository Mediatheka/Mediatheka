import { objectData, requestJson } from './settings';

/** The Audiobookshelf connection as the server answers it; the API key itself never comes back. */
export type AudiobookshelfSettings = {
  url: string | null;
  api_key_set: boolean;
  library_id: string | null;
  /** The library's name as Audiobookshelf last gave it; null for a library saved without one. */
  library_name: string | null;
};

export type AudiobookshelfLibrary = { id: string; name: string };

const nullableString = (value: unknown) => value === null || typeof value === 'string';

/** @public Loaded by new-settings-audiobooks.mjs through VM. */
export function validateAudiobooksEnabled(value: unknown): boolean {
  const record = objectData(value);
  if (typeof record.enabled !== 'boolean')
    throw new Error('Invalid audiobooks setting returned by server.');
  return record.enabled;
}

/** @public Loaded by new-settings-audiobooks.mjs through VM. */
export function validateAudiobookshelf(value: unknown): AudiobookshelfSettings {
  const record = objectData(value);
  if (
    !nullableString(record.url) ||
    typeof record.api_key_set !== 'boolean' ||
    !nullableString(record.library_id) ||
    !nullableString(record.library_name) ||
    'api_key' in record
  )
    throw new Error('Invalid Audiobookshelf settings returned by server.');
  return {
    url: record.url as string | null,
    api_key_set: record.api_key_set,
    library_id: record.library_id as string | null,
    library_name: record.library_name as string | null,
  };
}

/** @public Loaded by new-settings-audiobooks.mjs through VM. */
export function validateLibraries(value: unknown): AudiobookshelfLibrary[] {
  const { libraries } = objectData(value);
  if (
    !Array.isArray(libraries) ||
    !libraries.every(item => item && typeof item.id === 'string' && typeof item.name === 'string')
  )
    throw new Error('Invalid library list returned by server.');
  return libraries.map(({ id, name }) => ({ id, name }));
}

export async function loadAudiobooksEnabled(signal?: AbortSignal): Promise<boolean> {
  return validateAudiobooksEnabled(await requestJson('/api/audiobooks/settings/', { signal }));
}

export async function saveAudiobooksEnabled(enabled: boolean): Promise<boolean> {
  return validateAudiobooksEnabled(
    await requestJson('/api/audiobooks/settings/', {
      method: 'PUT',
      body: JSON.stringify({ enabled }),
    }),
  );
}

export async function loadAudiobookshelf(signal?: AbortSignal): Promise<AudiobookshelfSettings> {
  return validateAudiobookshelf(await requestJson('/api/audiobooks/audiobookshelf/', { signal }));
}

/** A partial update: null clears a field. A new URL clears the stored key on the server. */
export async function saveAudiobookshelf(
  update: Partial<{
    url: string | null;
    api_key: string | null;
    library_id: string | null;
    library_name: string | null;
  }>,
): Promise<AudiobookshelfSettings> {
  return validateAudiobookshelf(
    await requestJson('/api/audiobooks/audiobookshelf/', {
      method: 'PUT',
      body: JSON.stringify(update),
    }),
  );
}

/** The book libraries, and the settings with the saved library's current name. */
export async function testAudiobookshelf(): Promise<{
  libraries: AudiobookshelfLibrary[];
  settings: AudiobookshelfSettings;
}> {
  const answer = await requestJson('/api/audiobooks/audiobookshelf/test/', { method: 'POST' });
  return {
    libraries: validateLibraries(answer),
    settings: validateAudiobookshelf(objectData(answer).settings),
  };
}

/** An empty field clears the URL; anything else must be an http or https address. */
export function audiobookshelfUrl(draft: string): string | null {
  const value = draft.trim();
  if (!value) return null;
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new Error('Enter the address of Audiobookshelf, for example https://abs.example.com.');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:')
    throw new Error('Enter an http or https address.');
  return value;
}
