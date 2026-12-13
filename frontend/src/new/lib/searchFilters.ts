// Mirror the web search parser. Only consume filters supported by the selected scope.
const allowed = {
  all: [],
  video: ['type', 'active', 'channel', 'fuzzy'],
  channel: ['active', 'subscribed', 'fuzzy'],
  playlist: ['active', 'subscribed', 'fuzzy'],
  full: ['type', 'lang', 'source', 'channel', 'fuzzy'],
  audiobook: [],
} as const;

type Scope = keyof typeof allowed;
type Field = (typeof allowed)[Scope][number];
type Filters = Partial<Record<Field, string>>;

export function searchFilters(query: string) {
  const tokens: string[] = query.match(/(?:[^\s"]+|"[^"]*"?)+/gu) ?? [];
  const selector = tokens[0]?.match(/^(video|channel|playlist|full):(.*)$/s);
  let scope: Scope = selector ? (selector[1] as Scope) : 'all';
  if (selector) tokens.splice(0, 1, ...(selector[2] ? [selector[2]] : []));
  const values: Filters = {};
  const index = tokens.findIndex(token => /^type:(video|short|audiobook)$/i.test(token));
  if (index >= 0) {
    const type = tokens[index].slice(5).toLowerCase();
    if (type === 'audiobook' && scope === 'all') {
      scope = 'audiobook';
      tokens.splice(index, 1);
    } else if (type !== 'audiobook' && ['all', 'video', 'full'].includes(scope)) {
      if (scope === 'all') scope = 'video';
      values.type = type;
      tokens.splice(index, 1);
    }
  }
  const fields: readonly string[] = allowed[scope];
  const terms = tokens.filter(token => {
    const split = token.indexOf(':');
    const key = token.slice(0, split);
    if (split < 1 || key === 'type' || !fields.includes(key)) return true;
    values[key as Field] = token.slice(split + 1);
    return false;
  });

  function build(next: Scope, filters: Filters) {
    const prefix =
      next === 'audiobook'
        ? 'type:audiobook'
        : next === 'all' || (next === 'video' && filters.type)
          ? ''
          : next + ':';
    const result = [
      prefix,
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
    result:
      scope === 'video' && values.type ? values.type : scope === 'video' ? 'allVideos' : scope,
    select(result: string) {
      if (result === 'video' || result === 'short')
        return build('video', { ...values, type: result });
      return build(result === 'allVideos' ? 'video' : (result as Scope), {
        ...values,
        type: undefined,
      });
    },
    set(key: Field, value: string) {
      const implicit =
        key === 'subscribed' ? 'channel' : key === 'source' || key === 'lang' ? 'full' : 'video';
      return build(scope === 'all' ? implicit : scope, { ...values, [key]: value });
    },
    clear: () => terms.join(' '),
  };
}
