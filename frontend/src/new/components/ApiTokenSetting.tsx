import { EyeOff, Eye, ShieldOff } from 'lucide-react';
import { useState } from 'react';
import { requestJson } from '../lib/settings';
import { loadApiToken } from '../lib/settingsApplication';
import { useRowSave } from '../lib/settingsRow';
import { Button } from '../ui/button';
import { Input } from '../ui/input';
import { SettingsRow } from './SettingsRows';
import { useConfirm } from './useConfirm';

/** The token leaves the server only when it is asked for. */
export function ApiTokenSetting() {
  const { confirm, dialog } = useConfirm();
  const row = useRowSave('API token');
  const [token, setToken] = useState('');
  const busy = row.state.phase === 'saving';
  const load = async () => setToken(await loadApiToken());
  return (
    <SettingsRow
      label="API token"
      help="Gives other apps access to this account. Revoking it creates a new one."
      states={[row.state]}
    >
      {dialog}
      {token && (
        <Input
          readOnly
          aria-label="API token"
          className="w-56 font-mono text-xs"
          value={token}
          onFocus={event => event.target.select()}
        />
      )}
      <Button
        variant="secondary"
        disabled={busy}
        aria-label={token ? 'Hide API token' : 'Show API token'}
        onClick={async () => {
          if (token) setToken('');
          else if (await row.run(load)) row.clear();
        }}
      >
        {token ? <EyeOff aria-hidden="true" /> : <Eye aria-hidden="true" />}
        {token ? 'Hide' : 'Show'}
      </Button>
      {token && (
        <Button
          variant="destructive"
          disabled={busy}
          aria-label="Revoke API token"
          onClick={async () => {
            if (
              !(await confirm({
                title: 'Revoke the API Token?',
                description: 'Apps that use this token lose access. A new token replaces it.',
                actionLabel: 'Revoke',
                variant: 'destructive',
                icon: ShieldOff,
              }))
            )
              return;
            await row.run(async () => {
              await requestJson('/api/appsettings/token/', { method: 'DELETE' });
              setToken('');
              await load();
            }, 'Replaced');
          }}
        >
          <ShieldOff aria-hidden="true" />
          Revoke
        </Button>
      )}
    </SettingsRow>
  );
}
