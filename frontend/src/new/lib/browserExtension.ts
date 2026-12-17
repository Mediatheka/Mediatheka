// The page and the browser extension's isolated content script share only this meta element: the page
// asks with events on it, the extension answers in its data-status attribute. Nothing secret passes.
const EXTENSION_META = 'mediatheka-extension';
export const CHECK_TIMEOUT = 2000;
// The extension's own confirmation of the server waits for the user, so this bound is generous.
export const CONNECT_TIMEOUT = 60_000;

const statuses = ['available', 'connecting', 'connected', 'error'] as const;
type ExtensionStatus = (typeof statuses)[number];
export type ExtensionView =
  | ExtensionStatus
  | 'checking'
  | 'missing'
  | 'pending'
  | 'timeout'
  | 'cancelled';

type ExtensionState = {
  status?: ExtensionStatus;
  // Whether the extension answered since the latest check; a kept status alone may be stale.
  answered: boolean;
  checkExpired: boolean;
  requested: boolean;
  connectExpired: boolean;
  cancelled: boolean;
};

export const initialExtensionState: ExtensionState = {
  answered: false,
  checkExpired: false,
  requested: false,
  connectExpired: false,
  cancelled: false,
};

type ExtensionEvent =
  | { type: 'status'; value: string | null }
  | { type: 'check' }
  | { type: 'checkTimeout' }
  | { type: 'connect' }
  | { type: 'connectTimeout' };

export function extensionReducer(state: ExtensionState, event: ExtensionEvent): ExtensionState {
  switch (event.type) {
    case 'status': {
      const status = statuses.find(value => value === event.value);
      if (!status) return { ...state, status: undefined, answered: false };
      if (status === 'connecting')
        return {
          ...state,
          status,
          requested: true,
          answered: true,
          checkExpired: false,
          connectExpired: false,
        };
      return {
        status,
        answered: true,
        checkExpired: false,
        requested: false,
        connectExpired: false,
        // Back to available after a request: the user declined the extension's confirmation.
        cancelled: state.requested && status === 'available',
      };
    }
    // The LED keeps its last status while rechecking, so it does not flicker on every popover open.
    case 'check':
      return {
        ...state,
        answered: false,
        checkExpired: false,
        connectExpired: false,
        cancelled: false,
      };
    // Without a fresh answer the kept status is stale: the extension may be gone or broken.
    // A pending connect has its own, longer bound.
    case 'checkTimeout':
      return state.answered || state.requested
        ? state
        : { ...state, status: undefined, checkExpired: true };
    case 'connect':
      return { ...state, requested: true, connectExpired: false, cancelled: false };
    case 'connectTimeout':
      return state.requested ? { ...state, requested: false, connectExpired: true } : state;
  }
}

export function extensionView(state: ExtensionState): ExtensionView {
  if (state.connectExpired) return 'timeout';
  if (state.requested) return state.status === 'connecting' ? 'connecting' : 'pending';
  if (state.status === 'available' && state.cancelled) return 'cancelled';
  if (state.status) return state.status;
  return state.checkExpired ? 'missing' : 'checking';
}

const extensionRepo = 'https://github.com/Mediatheka/mediatheka-browser-extensions';
const releases = { url: extensionRepo + '/releases', label: 'View extension releases' };

export function extensionSetup(userAgent: string) {
  if (/Android/.test(userAgent) && /Firefox\//.test(userAgent))
    return {
      browser: 'Firefox for Android',
      ...releases,
      instructions:
        'Android support is experimental and requires Firefox 142 or later. Look for the signed mediatheka-firefox.xpi.',
    };
  if (/Android|iPhone|iPad|iPod|Mobile/.test(userAgent)) return undefined;
  if (/Firefox\//.test(userAgent))
    return {
      browser: 'Firefox',
      ...releases,
      instructions:
        'In Add-ons Manager, open the gear menu, choose Install Add-on From File and select the signed XPI (mediatheka-firefox.xpi).',
    };
  if (/Chrome\/|Chromium\//.test(userAgent))
    return {
      browser: 'Chrome',
      ...releases,
      instructions:
        'Extract mediatheka-chrome.zip. In a test profile, open Manage Extensions, enable Developer mode and choose Load unpacked. Select the folder containing manifest.json.',
    };
  if (/Macintosh/.test(userAgent) && /Safari\//.test(userAgent))
    return {
      browser: 'Safari',
      url: extensionRepo + '#chrome-and-safari-development-builds',
      label: 'View macOS build instructions',
      instructions:
        'Build and open the Mediatheka app with Xcode. In Safari settings, open Extensions and enable Mediatheka.',
    };
  return undefined;
}

export function serverUrl(base: string, origin: string) {
  return new URL(base, origin).href;
}

export type ExtensionMeta = {
  send: (request: 'check' | 'connect') => void;
  remove: () => void;
};

export function mountExtensionMeta(
  base: string,
  onStatus: (value: string | null) => void,
): ExtensionMeta {
  const meta = document.createElement('meta');
  meta.name = EXTENSION_META;
  meta.content = base;
  const observer = new MutationObserver(() => onStatus(meta.getAttribute('data-status')));
  observer.observe(meta, { attributes: true, attributeFilter: ['data-status'] });
  document.head.append(meta);
  return {
    send: request => meta.dispatchEvent(new Event(`mediatheka:${request}`)),
    remove: () => {
      observer.disconnect();
      meta.remove();
    },
  };
}

/**
 * A state change can remove the focused action (connecting, checking, connected); move focus to the
 * persistent status line instead of losing it.
 */
export function recoverFocus(status: HTMLElement | null, active: Element | null) {
  if (status && !status.parentElement?.contains(active)) status.focus();
}
