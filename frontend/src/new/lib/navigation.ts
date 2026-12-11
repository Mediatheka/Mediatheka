import NewRoutes from '../routes';

const knownPath =
  /^\/(?:$|channel\/(?:[\w-]+(?:\/(?:streams\/|shorts\/|podcasts\/|playlist\/|about\/|configuration\/|filter\/|ignored\/)?)?)?$|playlist\/(?:[\w-]+\/?)?$|video\/[\w-]+\/?$|(?:activity|downloads|search|dashboard)\/?$|debug\/issues\/?$|settings\/(?:(?:subscriptions|downloads|filter|ignored|library|system|tasks|info|user|application|scheduling|actions)\/)?$)/;

/** Accept known new UI routes only, never protocols, traversal or encoded separators. */
export function safeReturnTo(value: string | null): string {
  if (
    !value ||
    value.includes('\\') ||
    [...value].some(char => char.charCodeAt(0) <= 32 || char.charCodeAt(0) === 127)
  )
    return NewRoutes.Home;
  try {
    const url = new URL(value, 'https://return.invalid');
    if (url.origin !== 'https://return.invalid' || !value.startsWith('/') || value.startsWith('//'))
      return NewRoutes.Home;
    if (!knownPath.test(url.pathname) || url.pathname !== value.split(/[?#]/, 1)[0])
      return NewRoutes.Home;
    return `${url.pathname}${url.search}${url.hash}`;
  } catch {
    return NewRoutes.Home;
  }
}

/** Downloads and Settings → Tasks became Activity; their links keep the query, such as ?channel=. */
export function activityRedirect(url: string): string {
  return NewRoutes.Activity + new URL(url).search;
}

export function loginHref(value: string): string {
  return `${NewRoutes.Login}?next=${encodeURIComponent(safeReturnTo(value))}`;
}
