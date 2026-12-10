import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import {
  AccountStep,
  DatabaseStep,
  DoneStep,
  FoldersStep,
  SetupStepper,
  type DonePhase,
} from '../components/SetupSteps';
import { requestJson } from '../lib/settings';
import {
  afterFolders,
  firstStep,
  loadSetup,
  SetupError,
  setupFinished,
  setupSteps,
  stepAfterFailure,
  submitAccount,
  submitDatabase,
  validateAccount,
  validateDatabase,
  waitForApp,
  type AccountForm,
  type DatabaseForm,
  type FieldErrors,
  type SetupState,
  type SetupStep,
} from '../lib/setup';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '../ui/card';

/** The first run of a fresh install: folders, database, first administrator, then the app. */
export default function Setup() {
  const [state, setState] = useState<SetupState | null>(null);
  const [step, setStep] = useState<SetupStep>('folders');
  // Fixed at the first load, so the stepper does not change under the user when a folder becomes writable.
  const [steps, setSteps] = useState<{ id: SetupStep; label: string }[]>([]);
  const [loadError, setLoadError] = useState('');
  const [checking, setChecking] = useState(false);
  const [database, setDatabase] = useState<DatabaseForm>({
    host: '',
    port: '5432',
    username: 'postgres',
    password: '',
  });
  const [account, setAccount] = useState<AccountForm>({ username: '', password: '', confirm: '' });
  const [errors, setErrors] = useState<FieldErrors>({});
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState<{
    phase: DonePhase;
    signedIn: boolean;
    accountFromEnvironment: boolean;
    mediaHasVideos: boolean;
  }>({
    phase: 'starting',
    signedIn: true,
    accountFromEnvironment: false,
    mediaHasVideos: false,
  });
  const [rescan, setRescan] = useState<'idle' | 'starting' | 'started' | 'failed'>('idle');
  const heading = useRef<HTMLHeadingElement>(null);
  const loaded = useRef(false);

  const refresh = useCallback(async (initial: boolean) => {
    setChecking(true);
    setLoadError('');
    try {
      const next = await loadSetup();
      setState(next);
      if (initial) {
        setSteps(setupSteps(next));
        setStep(firstStep(next));
        // What the container settings give pre-fills the screens.
        const asked = next.databaseStep?.mode === 'ask' ? next.databaseStep : null;
        if (asked)
          setDatabase(form => ({
            ...form,
            host: asked.host ?? form.host,
            port: asked.port ? String(asked.port) : form.port,
          }));
        const name = next.accountName;
        if (name) setAccount(form => ({ ...form, username: name }));
      }
    } catch (caught) {
      // Setup is over: once the app answers, it or its sign-in takes over.
      if (setupFinished(caught)) {
        await waitForApp();
        window.location.replace('/');
      } else setLoadError(caught instanceof Error ? caught.message : 'Cannot load the setup.');
    } finally {
      setChecking(false);
    }
  }, []);

  useEffect(() => {
    if (loaded.current) return;
    loaded.current = true;
    void refresh(true);
  }, [refresh]);

  // Each step starts at its heading, so screen readers announce it and focus does not stay on a removed button.
  useEffect(() => {
    if (state) heading.current?.focus();
  }, [step, state]);

  const go = (next: SetupStep) => {
    setErrors({});
    setError('');
    setStep(next);
  };

  async function saveDatabase(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    const fixed = state?.databaseStep?.mode === 'environment';
    const found = validateDatabase(database, fixed);
    setErrors(found);
    setError('');
    if (Object.keys(found).length > 0) return;
    setBusy(true);
    try {
      const result = await submitDatabase(database, fixed);
      setDatabase(form => ({ ...form, password: '' }));
      setState(current => (current ? { ...current, database: result.database } : current));
      if (!result.complete) {
        go('account');
        return;
      }
      // The container settings give the account, or the database holds the administrator of an earlier run: setup is
      // over, the user signs in with that account.
      const outcome = {
        signedIn: false,
        accountFromEnvironment: state?.accountStep === false,
        mediaHasVideos: result.mediaHasVideos,
      };
      setDone({ phase: 'starting', ...outcome });
      go('done');
      const ready = await waitForApp();
      setDone({ phase: ready ? 'ready' : 'timeout', ...outcome });
    } catch (caught) {
      if (stepAfterFailure(caught) === 'folders') {
        await refresh(false);
        go('folders');
      } else if (caught instanceof SetupError && caught.field) {
        setErrors({ [caught.field]: caught.message });
        setError(caught.message);
      } else setError(caught instanceof Error ? caught.message : 'Setting up the database failed.');
    } finally {
      setBusy(false);
    }
  }

  async function saveAccount(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    const found = validateAccount(account);
    setErrors(found);
    setError('');
    if (Object.keys(found).length > 0) return;
    setBusy(true);
    try {
      const result = await submitAccount(account);
      setAccount({ username: account.username, password: '', confirm: '' });
      setDone({ phase: 'starting', accountFromEnvironment: false, ...result });
      go('done');
      const ready = await waitForApp();
      if (ready && result.signedIn && !result.mediaHasVideos) {
        window.location.assign('/');
        return;
      }
      setDone({ phase: ready ? 'ready' : 'timeout', accountFromEnvironment: false, ...result });
    } catch (caught) {
      const back = stepAfterFailure(caught);
      if (back === 'folders') {
        // The folders were writable at the start but no longer are: show them with their commands again.
        await refresh(false);
        go('folders');
        return;
      }
      if (back === 'database') go('database');
      if (caught instanceof SetupError && caught.field)
        setErrors({ [caught.field]: caught.message });
      setError(caught instanceof Error ? caught.message : 'Creating the account failed.');
    } finally {
      setBusy(false);
    }
  }

  async function startRescan() {
    setRescan('starting');
    try {
      await requestJson('/api/appsettings/rescan-filesystem/', { method: 'POST' });
      setRescan('started');
    } catch {
      setRescan('failed');
    }
  }

  return (
    <main className="mx-auto max-w-2xl space-y-4 p-6">
      <title>YouTube Archivar | Setup</title>
      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <img src="/favicon/logo.svg" alt="" width="28" height="28" />
            <h1>Set up YouTube Archivar</h1>
          </CardTitle>
          <CardDescription>A few short steps, then your library is ready.</CardDescription>
        </CardHeader>
        <CardContent className="space-y-6">
          {steps.length > 0 && <SetupStepper current={step} steps={steps} />}
          {loadError && (
            <div role="alert" className="space-y-2">
              <p>{loadError}</p>
              <button
                type="button"
                className="underline"
                onClick={() => void refresh(state === null)}
              >
                Try again
              </button>
            </div>
          )}
          {!state && !loadError && <p role="status">Loading the setup…</p>}
          {state && step === 'folders' && (
            <FoldersStep
              folders={state.folders}
              checking={checking}
              onCheck={() => void refresh(false)}
              onContinue={() => go(afterFolders(state))}
              headingRef={heading}
            />
          )}
          {state?.databaseStep && step === 'database' && (
            <DatabaseStep
              step={state.databaseStep}
              form={database}
              errors={errors}
              error={error}
              busy={busy}
              prepared={state.database}
              onChange={setDatabase}
              onSubmit={event => void saveDatabase(event)}
              onKeep={() => go('account')}
              headingRef={heading}
            />
          )}
          {state && step === 'account' && (
            <AccountStep
              form={account}
              errors={errors}
              error={error}
              busy={busy}
              onChange={setAccount}
              onSubmit={event => void saveAccount(event)}
              headingRef={heading}
            />
          )}
          {step === 'done' && (
            <DoneStep
              {...done}
              rescan={rescan}
              onRescan={() => void startRescan()}
              headingRef={heading}
            />
          )}
        </CardContent>
      </Card>
    </main>
  );
}
