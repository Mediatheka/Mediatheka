import type { FormEvent, ReactNode, Ref } from 'react';
import {
  ArrowRight,
  Check,
  CircleAlert,
  Database,
  FolderSync,
  RefreshCw,
  UserRoundPlus,
} from 'lucide-react';
import {
  chownAdvice,
  foldersReady,
  type AccountForm,
  type DatabaseForm,
  type FieldErrors,
  type FolderState,
  type SetupState,
  type SetupStep,
} from '../lib/setup';
import { Button } from '../ui/button';
import { Input } from '../ui/input';
import { Label } from '../ui/label';
import { countOf, plural } from '../lib/plural';

// The setup screens without state of their own: pages/Setup.tsx holds it, tests render them directly.

export function SetupStepper({
  current,
  steps,
}: {
  current: SetupStep;
  steps: readonly { id: SetupStep; label: string }[];
}) {
  const index = steps.findIndex(step => step.id === current);
  return (
    <ol aria-label="Setup steps" className="flex flex-wrap gap-2 text-sm">
      {steps.map((step, position) => (
        <li
          key={step.id}
          aria-current={step.id === current ? 'step' : undefined}
          className={`flex items-center gap-1 rounded-md border px-2 py-1 ${step.id === current ? 'bg-secondary font-medium text-secondary-foreground' : 'text-muted-foreground'}`}
        >
          {position < index && <Check aria-hidden="true" className="size-4" />}
          <span>
            {position + 1}. {step.label}
          </span>
          {position < index && <span className="sr-only">(done)</span>}
        </li>
      ))}
    </ol>
  );
}

function StepHeading({
  headingRef,
  children,
}: {
  headingRef?: Ref<HTMLHeadingElement>;
  children: ReactNode;
}) {
  return (
    <h2 ref={headingRef} tabIndex={-1} className="text-lg font-semibold outline-none">
      {children}
    </h2>
  );
}

function Field({
  id,
  label,
  error,
  hint,
  children,
}: {
  id: string;
  label: string;
  error?: string;
  hint?: string;
  children: ReactNode;
}) {
  return (
    <div className="space-y-1">
      <Label htmlFor={id}>{label}</Label>
      {children}
      {hint && (
        <p id={`${id}-hint`} className="text-sm text-muted-foreground">
          {hint}
        </p>
      )}
      {error && (
        <p id={`${id}-error`} className="text-sm text-destructive">
          {error}
        </p>
      )}
    </div>
  );
}

const described = (id: string, error?: string, hasHint = false) =>
  [hasHint ? `${id}-hint` : '', error ? `${id}-error` : ''].filter(Boolean).join(' ') || undefined;

function FolderRow({
  label,
  state,
  owner,
}: {
  label: string;
  state: FolderState;
  owner: { uid: number; gid: number };
}) {
  return (
    <li className="space-y-1 rounded-md border p-3">
      <p className="flex items-center gap-2 font-medium">
        {state.writable ? (
          <Check aria-hidden="true" className="size-4" />
        ) : (
          <CircleAlert aria-hidden="true" className="size-4 text-destructive" />
        )}
        {label} <code>{state.folder}</code>: {state.writable ? 'writable' : 'not writable'}
      </p>
      {state.hostFolder && (
        <p className="text-sm text-muted-foreground">
          On the server: <code>{state.hostFolder}</code>
        </p>
      )}
      {!state.writable && (
        <div className="space-y-1 text-sm">
          <p>
            YouTube Archivar runs as user {owner.uid}, group {owner.gid}. Give it the folder: run
            this in the Unraid terminal, then check again.
          </p>
          <pre className="overflow-x-auto rounded-md bg-muted p-2">
            <code>{chownAdvice(state, owner)}</code>
          </pre>
        </div>
      )}
    </li>
  );
}

export function FoldersStep({
  folders,
  checking,
  onCheck,
  onContinue,
  headingRef,
}: {
  folders: SetupState['folders'];
  checking: boolean;
  onCheck: () => void;
  onContinue: () => void;
  headingRef?: Ref<HTMLHeadingElement>;
}) {
  const ready = foldersReady(folders);
  const { count, named } = folders.lockedChannels;
  return (
    <section aria-labelledby="setup-folders" className="space-y-4">
      <StepHeading headingRef={headingRef}>
        <span id="setup-folders">Folders</span>
      </StepHeading>
      <p>
        YouTube Archivar keeps videos in the video folder and thumbnails, backups and its settings
        in appdata.
      </p>
      <ul className="space-y-2">
        <FolderRow label="Videos" state={folders.media} owner={folders.owner} />
        <FolderRow label="Appdata" state={folders.cache} owner={folders.owner} />
      </ul>
      {count > 0 && (
        <div role="note" className="space-y-1 text-sm">
          <p>
            {countOf(count, 'channel folder', 'channel folders')} in the video folder{' '}
            {plural(count, 'is', 'are')} not writable: {named.join(', ')}
            {count > named.length ? ', …' : ''}. Downloads into {plural(count, 'it', 'them')} fail
            until you give the video folder to the server
            {folders.media.writable
              ? ': run this in the Unraid terminal.'
              : ' with its command above.'}
          </p>
          {/* A writable root shows no command of its own, but its channel folders need the same one. */}
          {folders.media.writable && (
            <pre className="overflow-x-auto rounded-md bg-muted p-2">
              <code>{chownAdvice(folders.media, folders.owner)}</code>
            </pre>
          )}
        </div>
      )}
      <p role="status" className="text-sm">
        {checking ? 'Checking the folders…' : ready ? 'Both folders are writable.' : ''}
      </p>
      <div className="flex flex-wrap gap-2">
        <Button type="button" variant="secondary" onClick={onCheck} disabled={checking}>
          <RefreshCw aria-hidden="true" />
          Check again
        </Button>
        <Button type="button" variant="default" onClick={onContinue} disabled={!ready || checking}>
          <ArrowRight aria-hidden="true" />
          Continue
        </Button>
      </div>
      {!ready && (
        <p className="text-sm text-muted-foreground">
          Continue is available once both folders are writable.
        </p>
      )}
    </section>
  );
}

export function DatabaseStep({
  step,
  form,
  errors,
  error,
  busy,
  prepared,
  onChange,
  onSubmit,
  onKeep,
  headingRef,
}: {
  step: NonNullable<SetupState['databaseStep']>;
  form: DatabaseForm;
  errors: FieldErrors;
  error: string;
  busy: boolean;
  prepared: SetupState['database'];
  onChange: (form: DatabaseForm) => void;
  onSubmit: (event: FormEvent<HTMLFormElement>) => void;
  onKeep: () => void;
  headingRef?: Ref<HTMLHeadingElement>;
}) {
  const fixed = step.mode === 'environment';
  const field = (key: keyof DatabaseForm) => ({
    id: `setup-db-${key}`,
    name: key,
    value: form[key],
    'aria-invalid': errors[key] ? true : undefined,
    disabled: busy,
    onChange: (event: { target: { value: string } }) =>
      onChange({ ...form, [key]: event.target.value }),
  });
  return (
    <section aria-labelledby="setup-database" className="space-y-4">
      <StepHeading headingRef={headingRef}>
        <span id="setup-database">Database</span>
      </StepHeading>
      {fixed ? (
        <>
          <p>
            The container settings name a database that does not exist yet. With the PostgreSQL
            administrator login setup creates it once: the role with the password from the container
            settings, its database and the pg_trgm extension, then the tables. The administrator
            password is used once and never stored.
          </p>
          <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-sm">
            <dt className="text-muted-foreground">Server</dt>
            <dd>
              <code>
                {step.host}:{step.port}
              </code>
            </dd>
            <dt className="text-muted-foreground">Role</dt>
            <dd>
              <code>{step.role}</code>
            </dd>
            <dt className="text-muted-foreground">Database</dt>
            <dd>
              <code>{step.database}</code>
            </dd>
          </dl>
        </>
      ) : (
        <p>
          YouTube Archivar needs a PostgreSQL 18 server. With the administrator login it creates the
          restricted role <code>{step.role}</code>, the database <code>{step.database}</code> and
          the pg_trgm extension, then prepares the tables. The administrator password is used once
          and never stored.
        </p>
      )}
      {prepared && (
        <div className="space-y-2 rounded-md border p-3">
          <p>
            The database <code>{prepared.database}</code> on {prepared.host}:{prepared.port} is
            ready.
          </p>
          <Button type="button" variant="default" onClick={onKeep} disabled={busy}>
            <ArrowRight aria-hidden="true" />
            Continue with this database
          </Button>
        </div>
      )}
      {/* A prepared database is final: the server refuses the step again, so nobody can swap the connection. */}
      {!prepared && (
        <form
          onSubmit={onSubmit}
          noValidate
          className="space-y-3"
          aria-describedby={error ? 'setup-db-problem' : undefined}
        >
          {!fixed && (
            <>
              <Field
                id="setup-db-host"
                label="Host"
                error={errors.host}
                hint="Name or address of the PostgreSQL server, for example 192.168.1.10."
              >
                <Input
                  {...field('host')}
                  autoComplete="off"
                  required
                  aria-describedby={described('setup-db-host', errors.host, true)}
                />
              </Field>
              <Field id="setup-db-port" label="Port" error={errors.port}>
                <Input
                  {...field('port')}
                  inputMode="numeric"
                  required
                  aria-describedby={described('setup-db-port', errors.port)}
                />
              </Field>
            </>
          )}
          <Field id="setup-db-username" label="Administrator name" error={errors.username}>
            <Input
              {...field('username')}
              autoComplete="off"
              required
              aria-describedby={described('setup-db-username', errors.username)}
            />
          </Field>
          <Field id="setup-db-password" label="Administrator password" error={errors.password}>
            <Input
              {...field('password')}
              type="password"
              autoComplete="off"
              required
              aria-describedby={described('setup-db-password', errors.password)}
            />
          </Field>
          {error && (
            <p id="setup-db-problem" role="alert" className="text-sm text-destructive">
              {error}
            </p>
          )}
          <p role="status" className="text-sm">
            {busy ? 'Setting up the database. This can take a minute…' : ''}
          </p>
          <Button type="submit" variant="default" disabled={busy}>
            <Database aria-hidden="true" />
            Set up database
          </Button>
        </form>
      )}
    </section>
  );
}

export function AccountStep({
  form,
  errors,
  error,
  busy,
  onChange,
  onSubmit,
  headingRef,
}: {
  form: AccountForm;
  errors: FieldErrors;
  error: string;
  busy: boolean;
  onChange: (form: AccountForm) => void;
  onSubmit: (event: FormEvent<HTMLFormElement>) => void;
  headingRef?: Ref<HTMLHeadingElement>;
}) {
  const field = (key: keyof AccountForm) => ({
    id: `setup-account-${key}`,
    name: key,
    value: form[key],
    'aria-invalid': errors[key] ? true : undefined,
    disabled: busy,
    onChange: (event: { target: { value: string } }) =>
      onChange({ ...form, [key]: event.target.value }),
  });
  return (
    <section aria-labelledby="setup-account" className="space-y-4">
      <StepHeading headingRef={headingRef}>
        <span id="setup-account">Account</span>
      </StepHeading>
      <p>Create the first administrator of YouTube Archivar. You sign in with it from now on.</p>
      <form onSubmit={onSubmit} noValidate className="space-y-3">
        <Field id="setup-account-username" label="Username" error={errors.username}>
          <Input
            {...field('username')}
            autoComplete="username"
            maxLength={150}
            required
            aria-describedby={described('setup-account-username', errors.username)}
          />
        </Field>
        <Field
          id="setup-account-password"
          label="Password"
          error={errors.password}
          hint="At least 8 characters."
        >
          <Input
            {...field('password')}
            type="password"
            autoComplete="new-password"
            required
            aria-describedby={described('setup-account-password', errors.password, true)}
          />
        </Field>
        <Field id="setup-account-confirm" label="Repeat password" error={errors.confirm}>
          <Input
            {...field('confirm')}
            type="password"
            autoComplete="new-password"
            required
            aria-describedby={described('setup-account-confirm', errors.confirm)}
          />
        </Field>
        {error && (
          <p role="alert" className="text-sm text-destructive">
            {error}
          </p>
        )}
        <p role="status" className="text-sm">
          {busy ? 'Creating the account…' : ''}
        </p>
        <Button type="submit" variant="default" disabled={busy}>
          <UserRoundPlus aria-hidden="true" />
          Create account
        </Button>
      </form>
    </section>
  );
}

export type DonePhase = 'starting' | 'ready' | 'timeout';

export function DoneStep({
  phase,
  signedIn,
  accountFromEnvironment,
  mediaHasVideos,
  rescan,
  onRescan,
  headingRef,
}: {
  phase: DonePhase;
  signedIn: boolean;
  /** The container settings gave the first administrator, so setup signed nobody in. */
  accountFromEnvironment: boolean;
  mediaHasVideos: boolean;
  rescan: 'idle' | 'starting' | 'started' | 'failed';
  onRescan: () => void;
  headingRef?: Ref<HTMLHeadingElement>;
}) {
  return (
    <section aria-labelledby="setup-done" className="space-y-4">
      <StepHeading headingRef={headingRef}>
        <span id="setup-done">Done</span>
      </StepHeading>
      <p role="status">
        {phase === 'starting'
          ? 'YouTube Archivar is starting…'
          : phase === 'timeout'
            ? 'YouTube Archivar takes longer than usual to start. Check the container log, then reload this page.'
            : 'YouTube Archivar is ready.'}
      </p>
      {phase === 'ready' && !signedIn && (
        <p>
          {accountFromEnvironment
            ? 'Your administrator account is the one in the container settings (APP_USERNAME). '
            : 'An administrator existed already. '}
          <a href="/login/" className="underline">
            Sign in
          </a>{' '}
          with that account
          {mediaHasVideos
            ? ', then add the videos already in your video folder with the filesystem rescan under Settings → System.'
            : '.'}
        </p>
      )}
      {phase === 'ready' && signedIn && mediaHasVideos && (
        <div className="space-y-2 rounded-md border p-3">
          <p>
            Your video folder already holds videos in the layout channel ID / video ID.mp4, for
            example from TubeArchivist. The filesystem rescan adds them to the library.
          </p>
          <Button
            type="button"
            variant="default"
            onClick={onRescan}
            disabled={rescan === 'starting' || rescan === 'started'}
          >
            <FolderSync aria-hidden="true" />
            Start the filesystem rescan
          </Button>
          <p role="status" className="text-sm">
            {rescan === 'starting'
              ? 'Starting the rescan…'
              : rescan === 'started'
                ? 'The rescan runs in the background; its progress is in the header.'
                : ''}
          </p>
          {rescan === 'failed' && (
            <p role="alert" className="text-sm text-destructive">
              The rescan did not start. Start it later under Settings → System → Library.
            </p>
          )}
        </div>
      )}
      {/* A full load, so the app starts with the new session. */}
      {phase === 'ready' && signedIn && (
        <a
          href="/videos/"
          className="inline-flex rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground hover:bg-primary/90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-foreground focus-visible:ring-offset-2"
        >
          Go to Videos
        </a>
      )}
    </section>
  );
}
