import { ShieldOff } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { loadExtensionKeys, revokeExtensionKey, type ExtensionKey } from '../lib/extensionKeys';
import { settingsError } from '../lib/settings';
import { isoDateTime } from '../lib/settingsApplication';
import { useRowSave } from '../lib/settingsRow';
import { Button } from '../ui/button';
import { SettingsGroup, SettingsLoad, SettingsRow } from './SettingsRows';
import { useConfirm } from './useConfirm';

function ConnectedBrowser({
  browser,
  onRevoked,
}: {
  browser: ExtensionKey;
  onRevoked: () => void;
}) {
  const { confirm, dialog } = useConfirm();
  const row = useRowSave(`Revoke ${browser.name}`);
  const connected = isoDateTime(browser.created);
  async function revoke() {
    if (
      !(await confirm({
        title: `Revoke ${browser.name}?`,
        description:
          'The extension in this browser loses access to your account. You can connect it again.',
        actionLabel: 'Revoke',
        variant: 'destructive',
        icon: ShieldOff,
      }))
    )
      return;
    if (await row.run(() => revokeExtensionKey(browser.id))) onRevoked();
  }
  return (
    <SettingsRow
      label={browser.name}
      detail={
        <>
          Connected {connected} ·{' '}
          {browser.last_used ? `Last used ${isoDateTime(browser.last_used)}` : 'Not used yet'}
        </>
      }
      states={[row.state]}
    >
      {dialog}
      <Button
        variant="destructive"
        disabled={row.state.phase === 'saving'}
        aria-label={`Revoke ${browser.name}, connected ${connected}`}
        onClick={() => void revoke()}
      >
        <ShieldOff aria-hidden="true" />
        Revoke
      </Button>
    </SettingsRow>
  );
}

/** The browsers whose Mediatheka extension holds a key to this account. */
export function ConnectedBrowsers() {
  const [browsers, setBrowsers] = useState<ExtensionKey[]>();
  const [error, setError] = useState('');
  const [revision, setRevision] = useState(0);
  const [message, setMessage] = useState('');
  const status = useRef<HTMLParagraphElement>(null);
  useEffect(() => {
    let active = true;
    loadExtensionKeys()
      .then(list => {
        if (!active) return;
        setBrowsers(list);
        setError('');
      })
      .catch(caught => active && setError(settingsError(caught)));
    return () => {
      active = false;
    };
  }, [revision]);
  return (
    <SettingsGroup
      title="Connected Browsers"
      help="Browsers whose Mediatheka extension can use your account. A new password disconnects all of them, 90 days without use disconnects one."
    >
      <div>
        {browsers ? (
          <>
            {browsers.length > 0 && (
              <ul aria-label="Connected Browsers" className="divide-y">
                {browsers.map(browser => (
                  <li key={browser.id}>
                    <ConnectedBrowser
                      browser={browser}
                      onRevoked={() => {
                        setBrowsers(list => list?.filter(({ id }) => id !== browser.id));
                        setMessage(`Revoked ${browser.name}.`);
                        // The row and its button are gone; keep the keyboard position in this group.
                        status.current?.focus();
                      }}
                    />
                  </li>
                ))}
              </ul>
            )}
            {browsers.length === 0 && (
              <p className="px-4 py-2 text-sm text-muted-foreground">
                No browsers connected. Connect one in the Mediatheka browser extension.
              </p>
            )}
          </>
        ) : (
          <SettingsLoad
            name="connected browsers"
            error={error}
            retry={() => {
              setError('');
              setRevision(value => value + 1);
            }}
          />
        )}
        <p
          ref={status}
          role="status"
          tabIndex={-1}
          className={message ? 'px-4 py-2 text-sm text-muted-foreground' : 'sr-only'}
        >
          {message}
        </p>
      </div>
    </SettingsGroup>
  );
}
