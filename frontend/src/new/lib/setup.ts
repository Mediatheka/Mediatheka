// The web setup of a fresh install: the server answers every other API request with 503 and this header until the
// first administrator exists (server/src/features/setup).

const SETUP_HEADER = 'X-Setup-Required';
export const SETUP_PATH = '/setup/';

export type FolderState = {
  folder: string;
  hostFolder: string | null;
  writable: boolean;
  reason: string | null;
  reasonCode?: 'old_media_layout';
  command: string | null;
};

export type SetupState = {
  complete: boolean;
  folders: {
    owner: { uid: number; gid: number };
    media: FolderState;
    cache: FolderState;
    lockedChannels: { count: number; named: string[] };
  };
  database: { host: string; port: number; database: string; username: string } | null;
  /**
   * The database screen: "ask" for host, port and administrator; "environment" only for the administrator of the
   * database the container settings name. null when that database is ready.
   */
  databaseStep: {
    mode: 'ask' | 'environment';
    host: string | null;
    port: number | null;
    role: string;
    database: string;
  } | null;
  /** false when the container settings give the first administrator. */
  accountStep: boolean;
  accountName: string | null;
};

export type SetupStep = 'folders' | 'database' | 'account' | 'done';

const LABELS: Record<SetupStep, string> = {
  folders: 'Folders',
  database: 'Database',
  account: 'Account',
  done: 'Done',
};

/**
 * The screens this install shows. Values in the container settings skip theirs; the folder screen opens the full
 * setup, and otherwise shows only while a folder is not writable.
 */
export function setupSteps(state: SetupState): { id: SetupStep; label: string }[] {
  const ids: SetupStep[] = [];
  if (state.databaseStep?.mode === 'ask' || !foldersReady(state.folders)) ids.push('folders');
  if (state.databaseStep) ids.push('database');
  if (state.accountStep) ids.push('account');
  ids.push('done');
  return ids.map(id => ({ id, label: LABELS[id] }));
}

export type DatabaseForm = { host: string; port: string; username: string; password: string };
export type AccountForm = { username: string; password: string; confirm: string };
export type FieldErrors = Partial<Record<string, string>>;

/** Whether a response comes from a server that still runs its setup. */
export function needsSetup(response: Pick<Response, 'status' | 'headers'>): boolean {
  return response.status === 503 && response.headers.get(SETUP_HEADER) === '1';
}

/** Setup goes on only when the server can write both roots; channel folders only warn. */
export function foldersReady(state: SetupState['folders']): boolean {
  return state.media.writable && state.cache.writable;
}

/** The step to show after loading the state: a database from an earlier run resumes at the account. */
export function firstStep(state: SetupState): SetupStep {
  if (!foldersReady(state.folders)) return 'folders';
  if (state.databaseStep && !state.database)
    return state.databaseStep.mode === 'ask' ? 'folders' : 'database';
  return state.accountStep ? 'account' : 'done';
}

/** The step after the folders. */
export function afterFolders(state: SetupState): SetupStep {
  if (state.databaseStep && !state.database) return 'database';
  if (state.databaseStep?.mode === 'ask') return 'database';
  return state.accountStep ? 'account' : 'done';
}

/** The fix for a folder the server cannot write, as the text to show. */
export function chownAdvice(state: FolderState, owner: { uid: number; gid: number }): string {
  return (
    state.command ??
    `chown -R ${owner.uid}:${owner.gid} <the host folder you mapped to ${state.folder}>`
  );
}

/** Checks the form; with fixed (the container settings name the server) only the administrator. */
export function validateDatabase(form: DatabaseForm, fixed = false): FieldErrors {
  const errors: FieldErrors = {};
  if (fixed) {
    if (!form.username.trim()) errors.username = 'Enter the administrator name.';
    if (!form.password) errors.password = 'Enter the administrator password.';
    return errors;
  }
  if (!form.host.trim()) errors.host = 'Enter the PostgreSQL host.';
  else if (/[\s/?#@]/.test(form.host.trim()))
    errors.host = 'Enter a host name or address, without a scheme or path.';
  const port = Number(form.port);
  if (!Number.isInteger(port) || port < 1 || port > 65535)
    errors.port = 'Enter a port from 1 to 65535.';
  if (!form.username.trim()) errors.username = 'Enter the administrator name.';
  if (!form.password) errors.password = 'Enter the administrator password.';
  return errors;
}

export function validateAccount(form: AccountForm): FieldErrors {
  const errors: FieldErrors = {};
  const name = form.username.trim();
  if (!name) errors.username = 'Enter a username.';
  else if ([...name].length > 150) errors.username = 'Use at most 150 characters.';
  if (form.password.length < 8) errors.password = 'Use at least 8 characters.';
  else if (form.password !== form.confirm) errors.confirm = 'The passwords do not match.';
  return errors;
}

type Problem = { error?: string; field?: string | null; step?: string };

export class SetupError extends Error {
  readonly field: string | null;
  readonly step: string | null;
  /** The HTTP status; 0 when the server could not be reached. */
  readonly status: number;

  constructor(
    message: string,
    field: string | null = null,
    step: string | null = null,
    status = 0,
  ) {
    super(message);
    this.field = field;
    this.step = step;
    this.status = status;
  }
}

/**
 * The screen a refused step sends the user back to: the folders when they are no longer writable, the database when
 * it is missing; null keeps the current screen with the message.
 */
export function stepAfterFailure(error: unknown): 'folders' | 'database' | null {
  if (!(error instanceof SetupError)) return null;
  if (error.step === 'folders' || error.step === 'database') return error.step;
  return null;
}

/** Setup is over: this server finished it, or the app answers in its place. */
export function setupFinished(error: unknown): boolean {
  return error instanceof SetupError && (error.step === 'complete' || error.status === 404);
}

async function send<T>(path: string, body?: unknown, fetcher: typeof fetch = fetch): Promise<T> {
  let response: Response;
  try {
    response = await fetcher(path, {
      method: body === undefined ? 'GET' : 'POST',
      headers: body === undefined ? {} : { 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
      credentials: 'same-origin',
      cache: 'no-store',
    });
  } catch {
    throw new SetupError('Cannot reach Mediatheka. Check that the container runs, then try again.');
  }
  let data: unknown = null;
  try {
    data = await response.json();
  } catch {
    data = null;
  }
  if (!response.ok) {
    const problem = (data ?? {}) as Problem;
    throw new SetupError(
      problem.error ?? `Setup failed (${response.status}). Try again.`,
      problem.field ?? null,
      problem.step ?? null,
      response.status,
    );
  }
  return data as T;
}

export const loadSetup = (fetcher?: typeof fetch) =>
  send<SetupState>('/api/setup/', undefined, fetcher);

/** Sends the database step; with fixed only the administrator, the server takes the rest from its settings. */
export const submitDatabase = (form: DatabaseForm, fixed = false, fetcher?: typeof fetch) =>
  send<{
    database: NonNullable<SetupState['database']>;
    /** No account step follows: setup is over. */
    complete: boolean;
    mediaHasVideos: boolean;
  }>(
    '/api/setup/database/',
    fixed
      ? { username: form.username.trim(), password: form.password }
      : {
          host: form.host.trim(),
          port: Number(form.port),
          username: form.username.trim(),
          password: form.password,
        },
    fetcher,
  );

export const submitAccount = (form: AccountForm, fetcher?: typeof fetch) =>
  send<{ signedIn: boolean; mediaHasVideos: boolean }>(
    '/api/setup/account/',
    { username: form.username.trim(), password: form.password },
    fetcher,
  );

/**
 * After the last step the container ends setup and starts the app on the same port. Resolves once the app answers
 * the session the setup signed in, or false after the deadline.
 */
export async function waitForApp({
  fetcher = fetch,
  sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms)),
  attempts = 120,
}: {
  fetcher?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  attempts?: number;
} = {}): Promise<boolean> {
  for (let attempt = 0; attempt < attempts; attempt++) {
    try {
      const response = await fetcher('/api/ping/', {
        credentials: 'same-origin',
        cache: 'no-store',
      });
      if (response.ok) return true;
      // The app runs, but the session did not carry over: the user signs in.
      if (response.status === 401 || response.status === 403) return true;
    } catch {
      // The port is closed between setup and app.
    }
    await sleep(1000);
  }
  return false;
}
