export const mediaTypes = ['video', 'short', 'stream', 'audiobook', 'channel', 'playlist'] as const;
const videoTypes = mediaTypes.slice(0, 3);
export function selectionToken(key: string, selected: string[], options: readonly string[]) {
  const excluded = options.filter(value => !selected.includes(value));
  if (!excluded.length) return '';
  return excluded.length < selected.length
    ? '-' + key + ':' + excluded.join(',')
    : key + ':' + (selected.join(',') || 'none');
}

// Includes form a union. With exclusions alone, start with every available value.
// Leave an entire unknown operator untouched so it remains searchable text.
export function readSelection<T extends string>(
  tokens: string[],
  key: string,
  options: readonly T[],
  aliases: Record<string, string> = {},
) {
  const included = new Set<string>(),
    excluded = new Set<string>();
  const rest = tokens.filter(token => {
    const match = /^([+-]?)(type|status|subscribed|source):([^:]+)$/i.exec(token.toLowerCase());
    if (!match || match[2] !== key) return true;
    const values = match[3]
      .split(',')
      .flatMap(value => (Object.hasOwn(aliases, value) ? aliases[value].split(',') : [value]));
    if (!values.every(value => value === 'none' || options.includes(value as T))) return true;
    for (const value of values) (match[1] === '-' ? excluded : included).add(value);
    return false;
  });
  const selected = options.filter(
    value => (!included.size || included.has(value)) && !excluded.has(value),
  );
  return { rest, selected, explicit: rest.length !== tokens.length };
}

export type Subscription = 'yes' | 'no' | 'none';
export function readSubscription(tokens: string[]) {
  const normalized = tokens.map(token =>
    token.replace(
      /^([+-])(un)?subscribed$/i,
      (_, sign, un) => sign + 'subscribed:' + (un ? 'no' : 'yes'),
    ),
  );
  const result = readSelection(normalized, 'subscribed', ['yes', 'no'] as const, {
    subscribed: 'yes',
    unsubscribed: 'no',
  });
  const value: Subscription | undefined =
    result.selected.length === 2 ? undefined : result.selected.length ? result.selected[0] : 'none';
  return { rest: result.rest, value };
}
const allowed = {
  all: ['subscribed'],
  video: ['active', 'channel', 'fuzzy'],
  channel: ['active', 'subscribed', 'fuzzy'],
  playlist: ['active', 'subscribed', 'fuzzy'],
  full: ['lang', 'source', 'channel', 'fuzzy'],
  audiobook: [],
} as const;
type Scope = keyof typeof allowed;
type Field = (typeof allowed)[Scope][number] | 'type';
type Filters = Partial<Record<Field, string>>;
type Media = (typeof mediaTypes)[number];
function scopeFor(types: readonly Media[]): Scope {
  if (types.length && types.every(type => videoTypes.includes(type))) return 'video';
  if (
    types.length === 1 &&
    (types[0] === 'playlist' || types[0] === 'channel' || types[0] === 'audiobook')
  )
    return types[0];
  return 'all';
}

export function searchFilters(query: string) {
  const tokens: string[] = query.match(/(?:[^\s"]+|"[^"]*"?)+/gu) ?? [];
  const selector = tokens[0]?.match(/^(video|channel|playlist|full):(.*)$/s);
  const initial: Scope = selector ? (selector[1] as Scope) : 'all';
  if (selector) tokens.splice(0, 1, ...(selector[2] ? [selector[2]] : []));
  const options: readonly Media[] =
    initial === 'all'
      ? mediaTypes
      : initial === 'full' || initial === 'video'
        ? videoTypes
        : [initial];
  const { selected, rest, explicit } = readSelection(tokens, 'type', options);
  const scope = initial === 'full' ? 'full' : scopeFor(selected);
  const values: Filters = {};
  if (explicit) values.type = selected.join(',') || 'none';
  const fields: readonly string[] = allowed[scope];
  const subscriptions = selected.includes('channel') || selected.includes('playlist');
  const selection = subscriptions ? readSubscription(rest) : { rest, value: undefined };
  if (selection.value) values.subscribed = selection.value;
  const terms = selection.rest.filter(token => {
    const split = token.indexOf(':');
    const key = token.slice(0, split);
    if (split < 1 || key === 'subscribed' || !fields.includes(key)) return true;
    values[key as Field] = token.slice(split + 1);
    return false;
  });
  function build(next: Scope, filters: Filters) {
    const type = filters.type;
    const prefix =
      next === 'full'
        ? 'full:'
        : type
          ? ''
          : next === 'audiobook'
            ? 'type:audiobook'
            : next === 'all'
              ? ''
              : next + ':';
    const result = [
      prefix,
      type &&
        selectionToken(
          'type',
          type === 'none' ? [] : type.split(','),
          next === 'full' ? videoTypes : mediaTypes,
        ),
      ...allowed[next].map(key => (filters[key] ? key + ':' + filters[key] : '')),
      ...terms,
    ]
      .filter(Boolean)
      .join(' ');
    return result && !terms.length ? result + ' ' : result;
  }
  return {
    scope,
    values,
    selected,
    explicit,
    supportsProgress:
      scope !== 'full' &&
      selected.some(type => type !== 'channel' && (!selection.value || type === 'playlist')),
    subscriptions,
    subscription: selection.value,
    result: values.type ?? (scope === 'video' ? 'allVideos' : scope),
    selectTypes(next: Media[]) {
      const full = scope === 'full';
      const type =
        next.length === (full ? videoTypes : mediaTypes).length
          ? undefined
          : next.join(',') || 'none';
      return build(full ? 'full' : scopeFor(next), {
        ...values,
        type,
        subscribed:
          next.includes('channel') || next.includes('playlist') ? values.subscribed : undefined,
      });
    },
    select(result: string) {
      if (result === 'full' || (scope === 'full' && result === 'all'))
        return build(result === 'full' ? 'full' : values.type ? 'video' : 'all', values);
      if (result === 'video' || result === 'short' || result === 'stream')
        return build('video', { ...values, type: result });
      return build(result === 'allVideos' ? 'video' : (result as Scope), {
        ...values,
        type: undefined,
      });
    },
    set(key: Field, value: string) {
      const implicit =
        key === 'subscribed' ? 'channel' : key === 'source' || key === 'lang' ? 'full' : 'video';
      return build(scope === 'all' && key !== 'subscribed' ? implicit : scope, {
        ...values,
        [key]: value,
      });
    },
    clear: () => terms.join(' '),
  };
}
