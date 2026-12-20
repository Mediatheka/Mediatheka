import { Eraser, PlugZap } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import {
  audiobookshelfUrl,
  loadAudiobooksEnabled,
  loadAudiobookshelf,
  saveAudiobooksEnabled,
  saveAudiobookshelf,
  testAudiobookshelf,
  type AudiobookshelfLibrary,
  type AudiobookshelfSettings,
} from '../lib/audiobookSettings';
import { useAudiobooksFeature } from '../lib/audiobooks';
import { settingsError } from '../lib/settings';
import { useRowSave } from '../lib/settingsRow';
import { Button } from '../ui/button';
import { NativeSelect } from '../ui/native-select';
import { Switch } from '../ui/switch';
import { audioAnchors } from '../lib/settingsTopics';
import { SettingsLoad, SettingsRow, TextField } from './SettingsRows';
import { useConfirm } from './useConfirm';

/** The audiobooks switch and, while it is on, the optional Audiobookshelf connection (administrators only). */
export function AudiobookSettings() {
  const [enabled, setEnabled] = useState<boolean>();
  const [connection, setConnection] = useState<AudiobookshelfSettings>();
  const [error, setError] = useState('');
  const [revision, setRevision] = useState(0);
  const row = useRowSave('Audiobooks');
  useEffect(() => {
    const controller = new AbortController();
    Promise.all([loadAudiobooksEnabled(controller.signal), loadAudiobookshelf(controller.signal)])
      .then(([on, abs]) => {
        if (controller.signal.aborted) return;
        setEnabled(on);
        setConnection(abs);
        setError('');
      })
      .catch(caught => {
        if (!controller.signal.aborted) setError(settingsError(caught));
      });
    return () => controller.abort();
  }, [revision]);
  if (enabled === undefined || !connection)
    return (
      <SettingsLoad
        name="audiobook settings"
        error={error}
        retry={() => setRevision(value => value + 1)}
      />
    );
  return (
    <>
      <SettingsRow
        label="Audiobooks"
        htmlFor={audioAnchors.audiobooks}
        help="Download YouTube videos and playlists as audiobooks into /media/audiobooks, in a layout Audiobookshelf reads. Turning it off keeps every book."
        states={[row.state]}
      >
        <Switch
          id={audioAnchors.audiobooks}
          checked={enabled}
          disabled={row.state.phase === 'saving'}
          onCheckedChange={value =>
            void row.run(async () => {
              const saved = await saveAudiobooksEnabled(value);
              setEnabled(saved);
              // The navigation shows the page while the feature is on.
              useAudiobooksFeature.setState({ enabled: saved });
            })
          }
        />
      </SettingsRow>
      {enabled && <AudiobookshelfRows connection={connection} onChange={setConnection} />}
    </>
  );
}

/** @public Loaded by new-settings-audiobooks.mjs through VM. */
export function AudiobookshelfRows({
  connection,
  onChange,
}: {
  connection: AudiobookshelfSettings;
  onChange: (value: AudiobookshelfSettings) => void;
}) {
  const { confirm, dialog } = useConfirm();
  const urlRow = useRowSave('Audiobookshelf URL');
  const keyRow = useRowSave('API Key');
  const libraryRow = useRowSave('Library');
  const testRow = useRowSave('Connection');
  const [libraries, setLibraries] = useState<AudiobookshelfLibrary[]>();
  // Counts changes of address and key: a test that answers after one is about another connection.
  const connectionChanges = useRef(0);
  const save = async (update: Parameters<typeof saveAudiobookshelf>[0]) => {
    if ('url' in update || 'api_key' in update) connectionChanges.current += 1;
    onChange(await saveAudiobookshelf(update));
  };
  // The saved library stays listed under its saved name (its ID when it has none) until a test lists it.
  const saved = connection.library_id;
  const options = [
    ...(libraries ?? []),
    ...(saved && !libraries?.some(library => library.id === saved)
      ? [{ id: saved, name: connection.library_name ?? saved }]
      : []),
  ];
  return (
    <>
      {dialog}
      <SettingsRow
        label="Audiobookshelf URL"
        htmlFor={audioAnchors.url}
        help="Optional. Tells Audiobookshelf about new and changed books. A new address needs the API key and library again."
        states={[urlRow.state]}
      >
        <TextField
          id={audioAnchors.url}
          className="w-72"
          row={urlRow}
          placeholder="https://abs.example.com"
          value={connection.url ?? ''}
          parse={audiobookshelfUrl}
          onSave={async url => {
            await save({ url });
            // The server clears key and library with a new address; the old server's libraries go too.
            setLibraries(undefined);
          }}
        />
      </SettingsRow>
      <SettingsRow
        label="API Key"
        htmlFor={audioAnchors.key}
        help="An Audiobookshelf administrator's API key. Stored encrypted and never shown again."
        detail={connection.api_key_set ? 'set' : 'not set'}
        states={[keyRow.state]}
      >
        <TextField
          id={audioAnchors.key}
          type="password"
          className="w-72"
          row={keyRow}
          placeholder={connection.api_key_set ? 'Enter a new key to replace it' : 'Not set'}
          value=""
          parse={draft => {
            const key = draft.trim();
            if (!key) throw new Error('Enter the API key.');
            return key;
          }}
          onSave={api_key => save({ api_key })}
        />
        {connection.api_key_set && (
          <Button
            variant="destructive"
            disabled={keyRow.state.phase === 'saving'}
            onClick={async () => {
              if (
                !(await confirm({
                  title: 'Clear the API Key?',
                  description:
                    'Audiobookshelf hears of no further changes until a key is entered again.',
                  actionLabel: 'Clear Key',
                  variant: 'destructive',
                  icon: Eraser,
                }))
              )
                return;
              await keyRow.run(() => save({ api_key: null }));
            }}
          >
            <Eraser aria-hidden="true" />
            Clear Key
          </Button>
        )}
      </SettingsRow>
      <SettingsRow
        label="Library"
        htmlFor={audioAnchors.library}
        help="The Audiobookshelf library whose folder is this server's /media/audiobooks."
        states={[libraryRow.state]}
      >
        <NativeSelect
          id={audioAnchors.library}
          className="w-72"
          value={connection.library_id ?? ''}
          disabled={libraryRow.state.phase === 'saving' || options.length === 0}
          onChange={event => {
            const library_id = event.target.value || null;
            const library_name = options.find(library => library.id === library_id)?.name ?? null;
            void libraryRow.run(() => save({ library_id, library_name }));
          }}
        >
          <option value="" disabled={options.length > 0}>
            {options.length ? 'No Library' : 'Test the connection to list libraries'}
          </option>
          {options.map(library => (
            <option key={library.id} value={library.id}>
              {library.name}
            </option>
          ))}
        </NativeSelect>
      </SettingsRow>
      <SettingsRow label="Connection" states={[testRow.state]}>
        <Button
          variant="secondary"
          disabled={testRow.state.phase === 'saving' || !connection.url || !connection.api_key_set}
          onClick={() =>
            void testRow.run(async () => {
              const asked = connectionChanges.current;
              const { libraries: found, settings } = await testAudiobookshelf();
              if (connectionChanges.current !== asked)
                throw new Error('The connection changed during the test. Test it again.');
              setLibraries(found);
              // The saved library may have been renamed in Audiobookshelf.
              onChange(settings);
              if (found.length === 0)
                throw new Error('Connected, but Audiobookshelf has no book library.');
            }, 'Connected')
          }
        >
          <PlugZap aria-hidden="true" />
          Test Connection
        </Button>
      </SettingsRow>
    </>
  );
}
