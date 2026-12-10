import { useEffect, useState } from 'react';
import { Plus, X } from 'lucide-react';
import { loadOrigins, originOf, saveOrigins, type Origins } from '../lib/origins';
import { settingsError } from '../lib/settings';
import { useRowSave } from '../lib/settingsRow';
import { Button } from '../ui/button';
import { Input } from '../ui/input';
import { SettingsRow } from './SettingsRows';

/** The web addresses the server accepts: the one setup recorded, those added here and APP_HOST's. */
export function OriginSettings() {
  const row = useRowSave('Web addresses');
  const [origins, setOrigins] = useState<Origins | null>(null);
  const [loadError, setLoadError] = useState('');
  const [draft, setDraft] = useState('');
  const busy = row.state.phase === 'saving';

  useEffect(() => {
    let active = true;
    loadOrigins()
      .then(value => active && setOrigins(value))
      .catch(error => active && setLoadError(settingsError(error)));
    return () => {
      active = false;
    };
  }, []);

  const save = (next: string[], done: string) =>
    row.run(async () => setOrigins(await saveOrigins(next)), done);

  async function add() {
    if (!origins) return;
    const origin = originOf(draft);
    if (!origin) {
      row.fail('Enter an address like https://youtube.example.com, without a path.');
      return;
    }
    if (
      await save([...origins.stored.filter(entry => entry !== origin), origin], `Added ${origin}`)
    )
      setDraft('');
  }

  return (
    <SettingsRow
      label="Web addresses"
      htmlFor="origin-new"
      help="The addresses you open YouTube Archivar at. Requests sent to any other address fail the host and CSRF checks. Setup recorded the address it ran at."
      states={[row.state]}
      detail={loadError || undefined}
    >
      {origins && (
        <div className="flex w-full flex-col gap-2">
          <ul aria-label="Accepted web addresses" className="space-y-1">
            {origins.environment.map(origin => (
              <li key={`env-${origin}`} className="text-sm">
                <code>{origin}</code> <span className="text-muted-foreground">(APP_HOST)</span>
              </li>
            ))}
            {origins.stored.map(origin => (
              <li key={origin} className="flex items-center gap-1 text-sm">
                <code>{origin}</code>
                {origins.editable && (
                  <Button
                    variant="ghost"
                    size="icon"
                    disabled={busy}
                    aria-label={`Remove ${origin}`}
                    onClick={() =>
                      void save(
                        origins.stored.filter(entry => entry !== origin),
                        `Removed ${origin}`,
                      )
                    }
                  >
                    <X aria-hidden="true" />
                  </Button>
                )}
              </li>
            ))}
          </ul>
          {origins.editable ? (
            <form
              className="flex flex-wrap gap-2"
              onSubmit={event => {
                event.preventDefault();
                void add();
              }}
            >
              <Input
                id="origin-new"
                className="w-64"
                placeholder="https://youtube.example.com"
                value={draft}
                disabled={busy}
                onChange={event => setDraft(event.target.value)}
              />
              <Button type="submit" variant="default" disabled={busy || !draft.trim()}>
                <Plus aria-hidden="true" />
                Add
              </Button>
            </form>
          ) : (
            <p className="text-sm text-muted-foreground">
              APP_HOST in the container settings sets these.
            </p>
          )}
        </div>
      )}
    </SettingsRow>
  );
}
