import { useEffect, useReducer, useRef, useState, type Ref } from 'react';
import { Plug, Puzzle, RotateCcw } from 'lucide-react';
import {
  CHECK_TIMEOUT,
  CONNECT_TIMEOUT,
  extensionReducer,
  extensionSetup,
  extensionView,
  initialExtensionState,
  mountExtensionMeta,
  recoverFocus,
  serverUrl,
  type ExtensionMeta,
  type ExtensionView,
} from '../lib/browserExtension';
import { cn } from '../lib/utils';
import { Button } from '../ui/button';
import { Popover, PopoverContent, PopoverTrigger } from '../ui/popover';

const copy: Record<ExtensionView, { label: string; detail: string; led: string }> = {
  checking: {
    label: 'Checking',
    detail: 'Looking for the Mediatheka extension…',
    led: 'bg-muted-foreground motion-safe:animate-pulse',
  },
  missing: {
    label: 'Not Found',
    detail: 'The Mediatheka extension did not answer on this page.',
    led: 'border border-muted-foreground bg-transparent',
  },
  available: {
    label: 'Not Connected',
    detail: 'Installed, but not connected to this server.',
    led: 'bg-primary',
  },
  cancelled: {
    label: 'Not Connected',
    detail: 'Not connected. The server was not confirmed in the extension.',
    led: 'bg-primary',
  },
  pending: {
    label: 'Waiting for Confirmation',
    detail: 'Confirm this server in the extension’s dialog.',
    led: 'bg-warning motion-safe:animate-pulse',
  },
  connecting: {
    label: 'Connecting',
    detail: 'Connecting to this server…',
    led: 'bg-warning motion-safe:animate-pulse',
  },
  connected: {
    label: 'Connected',
    detail: 'Connected to this server.',
    led: 'bg-success',
  },
  error: {
    label: 'Error',
    detail: 'The extension could not connect to this server.',
    led: 'bg-destructive',
  },
  timeout: {
    label: 'No Answer',
    detail: 'The extension did not answer in time.',
    led: 'bg-destructive',
  },
};

function extensionLabel(view: ExtensionView) {
  return `Browser Extension: ${copy[view].label}`;
}

/** The popover body for one state. @public Rendered by new-browser-extension.mjs. */
export function ExtensionPanel({
  view,
  server,
  userAgent,
  statusRef,
  onCheck,
  onConnect,
}: {
  view: ExtensionView;
  server: string;
  userAgent: string;
  statusRef?: Ref<HTMLParagraphElement>;
  onCheck: () => void;
  onConnect: () => void;
}) {
  const setup = extensionSetup(userAgent);
  const canConnect = ['available', 'cancelled', 'error', 'timeout', 'pending'].includes(view);
  const waiting = view === 'pending';
  return (
    <div className="space-y-3">
      <h2 id="extension-heading" className="text-sm font-semibold">
        Browser Extension
      </h2>
      <p
        ref={statusRef}
        role="status"
        aria-live="polite"
        tabIndex={-1}
        className={cn('text-sm', (view === 'error' || view === 'timeout') && 'text-destructive')}
      >
        {copy[view].detail}
      </p>
      {canConnect && (
        <>
          <p className="text-xs text-muted-foreground">
            The extension asks you to confirm{' '}
            <span className="font-medium break-all">{server}</span> as the active server for
            YouTube.
          </p>
          {(view === 'error' || view === 'timeout') && (
            <p className="text-xs text-muted-foreground">
              If site access changed, open Mediatheka in the browser toolbar and choose Connect or
              Retry.
            </p>
          )}
          <Button
            className="w-full"
            aria-disabled={waiting}
            onClick={() => {
              if (!waiting) onConnect();
            }}
          >
            <Plug aria-hidden="true" />
            {waiting
              ? 'Waiting for confirmation…'
              : view === 'available'
                ? 'Connect Extension'
                : 'Try Again'}
          </Button>
        </>
      )}
      {view === 'missing' && (
        <>
          {setup ? (
            <details className="text-sm">
              <summary className="cursor-pointer font-medium">
                Set Up Mediatheka for {setup.browser}
              </summary>
              <p className="mt-2">{setup.instructions}</p>
              <a
                className="mt-2 inline-block underline underline-offset-4"
                href={setup.url}
                target="_blank"
                rel="noreferrer"
              >
                {setup.label}
              </a>
            </details>
          ) : (
            <p className="text-sm">Use a desktop browser with Firefox, Chrome or Safari on Mac.</p>
          )}
          <p className="text-xs text-muted-foreground">
            Already installed? Open Mediatheka from the browser toolbar on this page and choose
            Connect or Retry to allow access to this site.
          </p>
          <Button variant="secondary" className="w-full" onClick={onCheck}>
            <RotateCcw aria-hidden="true" />
            Check Again
          </Button>
        </>
      )}
    </div>
  );
}

/** The header LED for the browser extension, mounted only while signed in. */
export function ExtensionIndicator() {
  const [state, dispatch] = useReducer(extensionReducer, initialExtensionState);
  const [checkRun, setCheckRun] = useState(0);
  const [open, setOpen] = useState(false);
  const meta = useRef<ExtensionMeta>(undefined);
  const status = useRef<HTMLParagraphElement>(null);
  const view = extensionView(state);
  const base = import.meta.env.BASE_URL;

  useEffect(() => {
    const mounted = mountExtensionMeta(base, value => dispatch({ type: 'status', value }));
    meta.current = mounted;
    mounted.send('check');
    return () => {
      mounted.remove();
      meta.current = undefined;
    };
  }, [base]);
  useEffect(() => {
    const timer = setTimeout(() => dispatch({ type: 'checkTimeout' }), CHECK_TIMEOUT);
    return () => clearTimeout(timer);
  }, [checkRun]);
  useEffect(() => {
    if (!state.requested) return;
    const timer = setTimeout(() => dispatch({ type: 'connectTimeout' }), CONNECT_TIMEOUT);
    return () => clearTimeout(timer);
  }, [state.requested]);
  const shown = useRef(view);
  useEffect(() => {
    if (shown.current === view) return;
    shown.current = view;
    if (open) recoverFocus(status.current, document.activeElement);
  }, [open, view]);

  const check = () => {
    dispatch({ type: 'check' });
    meta.current?.send('check');
    setCheckRun(run => run + 1);
  };
  const label = extensionLabel(view);
  return (
    <Popover
      open={open}
      onOpenChange={next => {
        setOpen(next);
        if (next && !state.requested) check();
      }}
    >
      <PopoverTrigger asChild>
        <Button variant="ghost" size="icon" aria-label={label} title={label} className="relative">
          <ExtensionIcon view={view} />
        </Button>
      </PopoverTrigger>
      <PopoverContent align="end" aria-labelledby="extension-heading" className="w-72 p-3">
        {open && (
          <ExtensionPanel
            view={view}
            server={serverUrl(base, window.location.origin)}
            userAgent={navigator.userAgent}
            statusRef={status}
            onCheck={check}
            onConnect={() => {
              dispatch({ type: 'connect' });
              meta.current?.send('connect');
            }}
          />
        )}
      </PopoverContent>
    </Popover>
  );
}

function ExtensionIcon({ view }: { view: ExtensionView }) {
  return (
    <>
      <Puzzle aria-hidden="true" />
      <span
        aria-hidden="true"
        data-led={view}
        className={cn(
          'absolute right-1.5 bottom-1.5 size-2.5 rounded-full ring-2 ring-background',
          copy[view].led,
        )}
      />
    </>
  );
}
