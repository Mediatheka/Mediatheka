import { LogOut } from 'lucide-react';
import { useState } from 'react';
import logOut from '../../api/actions/logOut';
import { useAuthStore } from '../../stores/AuthDataStore';
import NewRoutes from '../routes';
import { Button } from '../ui/button';
import { SettingsGroup, SettingsRow } from './SettingsRows';

export function AccountSettings() {
  const loggingOut = useAuthStore(state => state.loggingOut);
  const [error, setError] = useState('');
  async function logout() {
    useAuthStore.setState({ loggingOut: true });
    setError('');
    try {
      const response = await logOut();
      if (response.status < 200 || response.status >= 300 || response.error)
        throw new Error('Sign-out failed.');
      // Federated accounts also end the provider session.
      const url = response.data?.logout_url;
      window.location.assign(url?.startsWith('https://') ? url : NewRoutes.Login);
    } catch {
      setError('Sign-out failed. Try again.');
      useAuthStore.setState({ loggingOut: false });
    }
  }
  return (
    <SettingsGroup title="Account">
      <SettingsRow label="Current session">
        <Button type="button" variant="secondary" disabled={loggingOut} onClick={logout}>
          <LogOut aria-hidden="true" />
          Sign out
        </Button>
        {error && <p role="alert">{error}</p>}
      </SettingsRow>
    </SettingsGroup>
  );
}
