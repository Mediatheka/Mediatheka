import { RotateCcw, LogIn } from 'lucide-react';
import { useEffect, useState, type FormEvent } from 'react';
import { useSearchParams } from 'react-router-dom';
import signIn from '../../api/actions/signIn';
import loadAuth from '../../api/loader/loadAuth';
import loadAuthOptions, { type AuthOptionsType } from '../../api/loader/loadAuthOptions';
import { safeReturnTo } from '../lib/navigation';
import { needsSetup, SETUP_PATH } from '../lib/setup';
import { Button } from '../ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '../ui/card';
import { Input } from '../ui/input';
import { Label } from '../ui/label';
import { Checkbox } from '../ui/checkbox';

export default function Login() {
  const [params] = useSearchParams();
  const returnTo = safeReturnTo(params.get('next'));
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [remember, setRemember] = useState(false);
  const [busy, setBusy] = useState(false);
  const [checking, setChecking] = useState(true);
  const [error, setError] = useState(
    params.has('oidc_error') ? 'Single sign-on failed. Try again.' : '',
  );
  const [retry, setRetry] = useState(0);
  const [authOptions, setAuthOptions] = useState<AuthOptionsType | null>(null);
  const [anonymous, setAnonymous] = useState(false);
  // Error, logout and failed-silent visits must stay on this page.
  const silentAllowed = !['oidc_silent', 'oidc_error', 'logged_out'].some(key => params.has(key));
  useEffect(() => {
    let active = true;
    loadAuthOptions()
      .then(response => {
        if (!active) return;
        if (response.data && !response.error && response.status === 200)
          setAuthOptions(response.data);
        else setError('Sign-in options unavailable. Retry the connection.');
      })
      .catch(() => {
        if (active) {
          setAuthOptions(null);
          setError('Sign-in options unavailable. Retry the connection.');
        }
      });
    loadAuth()
      .then(response => {
        if (!active) return;
        if (response.ok) window.location.replace(returnTo);
        else if (needsSetup(response)) window.location.replace(SETUP_PATH);
        else if (response.status !== 401 && response.status !== 403)
          setError('Server unavailable. Check your server configuration and retry.');
        else setAnonymous(true);
      })
      .catch(() => {
        if (active) setError('Server unavailable. Check your server configuration and retry.');
      })
      .finally(() => {
        if (active) setChecking(false);
      });
    return () => {
      active = false;
    };
  }, [returnTo, retry]);
  useEffect(() => {
    // Existing provider session signs in without showing this page; a failure
    // returns with oidc_silent so this runs at most once per visit.
    if (
      anonymous &&
      silentAllowed &&
      authOptions?.oidc_enabled &&
      authOptions.oidc_login_url === '/api/user/oidc/login/'
    )
      window.location.replace(
        `${authOptions.oidc_login_url}?prompt=none&next=${encodeURIComponent(returnTo)}`,
      );
  }, [anonymous, silentAllowed, authOptions, returnTo]);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      const response = await signIn(username, password, remember);
      if (response.status === 204) {
        window.location.assign(returnTo);
        return;
      }
      setError(
        response.status === 400 || response.status === 401 || response.status === 403
          ? 'Sign-in failed. Check your username and password, then try again.'
          : 'Sign-in unavailable. Try again.',
      );
    } catch {
      setError('Unable to reach the server. Try again.');
    } finally {
      setBusy(false);
    }
  }
  // Password sign-in is off while OIDC is on; unknown options keep the form.
  const showForm = authOptions?.local_login_enabled !== false;
  const feedback = (
    <>
      {error && (
        <div role="alert" className="space-y-2">
          <p>{error}</p>
          {!error.startsWith('Sign-in failed') && (
            <>
              <Button
                type="button"
                variant="default"
                onClick={() => {
                  setError('');
                  setChecking(true);
                  setRetry(value => value + 1);
                }}
              >
                <RotateCcw aria-hidden="true" />
                Retry connection
              </Button>
              <p className="text-sm text-muted-foreground">
                Verify APP_HOST matches {window.location.origin} and PostgreSQL is reachable.
              </p>
            </>
          )}
        </div>
      )}
      {checking && <p role="status">Checking session…</p>}
    </>
  );
  return (
    <main className="mx-auto max-w-md space-y-4 p-6">
      <title>YouTube Archivar | Sign in</title>
      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <img src="/favicon/logo.svg" alt="" width="28" height="28" />
            YouTube Archivar
          </CardTitle>
          <CardDescription>Your self-hosted YouTube library</CardDescription>
        </CardHeader>
        <CardContent>
          {authOptions?.oidc_enabled && authOptions.oidc_login_url === '/api/user/oidc/login/' && (
            <a
              className="mb-4 inline-flex rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground hover:bg-primary/90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-foreground focus-visible:ring-offset-2 focus-visible:ring-offset-background"
              href={`${authOptions.oidc_login_url}?next=${encodeURIComponent(returnTo)}`}
            >
              Sign in with single sign-on
            </a>
          )}
          {showForm ? (
            <form onSubmit={submit} className="space-y-4">
              <div className="space-y-2">
                <Label htmlFor="username">Username</Label>
                <Input
                  id="username"
                  name="username"
                  autoComplete="username"
                  maxLength={150}
                  required
                  value={username}
                  onChange={event => setUsername(event.target.value)}
                />
              </div>
              <div className="space-y-2">
                <Label htmlFor="password">Password</Label>
                <Input
                  id="password"
                  name="password"
                  type="password"
                  autoComplete="current-password"
                  required
                  value={password}
                  onChange={event => setPassword(event.target.value)}
                />
              </div>
              <div className="flex items-center gap-2">
                <Checkbox
                  id="remember"
                  checked={remember}
                  onCheckedChange={value => setRemember(value === true)}
                />
                <Label htmlFor="remember">Remember me</Label>
              </div>
              {feedback}
              <Button variant="default" type="submit" disabled={busy || checking}>
                <LogIn aria-hidden="true" />
                {busy ? 'Signing in…' : 'Sign in'}
              </Button>
            </form>
          ) : (
            feedback
          )}
        </CardContent>
      </Card>
    </main>
  );
}
