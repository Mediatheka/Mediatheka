import { ChevronLeft, ChevronRight, Save, Trash2, Undo2 } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import applyTitleFilter, { titleFilterPath } from '../../api/actions/applyTitleFilter';
import APIClient from '../../functions/APIClient';
import { downloadStatusLabel, type DownloadRecord } from '../lib/download';
import NewRoutes from '../routes';
import { assertResponse, errorMessage } from '../videoMetadata';
import { Badge } from '../ui/badge';
import { Button } from '../ui/button';
import { Card } from '../ui/card';
import { Switch } from '../ui/switch';
import { Textarea } from '../ui/textarea';
import { useSettled } from '../lib/useSettled';
import { PinnedSearch } from './PinnedSearch';
import { useConfirm } from './useConfirm';

type Title = {
  id: string;
  title: string;
  published: string | null;
  match: [number, number] | null;
  status: 'archived' | 'pending' | 'ignore';
  ignore_reason: DownloadRecord['ignore_reason'] | null;
  channel_id: string;
  channel_name: string | null;
  channel_indexed: boolean;
};

type Target = { id: string; title: string; published: string | null; channel_name: string | null };

/** One page of the scope's titles, with counts over the whole scope whatever the search finds. */
type Titles = {
  rows: Title[];
  page: number;
  page_size: number;
  found: number;
  total: number;
  matches: number;
  archived_matches: number;
  channels: number;
  matching_channels: number;
  targets?: Target[];
};

async function loadTitles(
  channelId: string | undefined,
  body: {
    pattern: string;
    search?: string;
    page?: number;
    only_matching?: boolean;
    targets?: boolean;
  },
  signal?: AbortSignal,
): Promise<Titles> {
  const response = await APIClient<Titles>(titleFilterPath(channelId, 'titles'), {
    method: 'POST',
    body,
    signal,
  });
  assertResponse(response);
  const data = response.data;
  const count = (value: unknown) => Number.isSafeInteger(value) && (value as number) >= 0;
  if (
    !data ||
    !Array.isArray(data.rows) ||
    ![data.page, data.page_size, data.found, data.total, data.matches, data.archived_matches].every(
      count,
    ) ||
    (body.targets && !Array.isArray(data.targets))
  )
    throw new Error('Invalid title list');
  return data;
}

const number = new Intl.NumberFormat();
const videosText = (count: number) => `${number.format(count)} ${count === 1 ? 'video' : 'videos'}`;

/**
 * A workbench for a title filter: the titles the server knows in its scope, archived, pending or ignored,
 * marked live against the pattern being written. With a channel ID the scope is that channel and its own
 * filter; without one it is every channel and the global filter.
 */
export function TitleFilter({
  channelId,
  stored,
  pending,
  save,
  refresh,
}: {
  channelId?: string;
  stored: string;
  pending: boolean;
  /** Stores the pattern, null for none; false when that failed and the caller shows why. */
  save: (pattern: string | null) => Promise<boolean>;
  /** Reloads what the surrounding page shows of the scope. */
  refresh: () => void;
}) {
  const global = channelId === undefined;
  const [draft, setDraft] = useState(stored);
  const [search, setSearch] = useState('');
  const [page, setPage] = useState(1);
  const [onlyMatches, setOnlyMatches] = useState(false);
  const [result, setResult] = useState<{ key: string; data?: Titles; error?: string }>();
  const [saved, setSaved] = useState('');
  const [applyResult, setApplyResult] = useState('');
  const [applyError, setApplyError] = useState('');
  const [applying, setApplying] = useState(false);
  const [revision, setRevision] = useState(0);
  const { confirm, dialog } = useConfirm();
  const busy = pending || applying;

  const pattern = useSettled(draft);
  const query = useSettled(search).trim();
  const key = JSON.stringify([channelId, revision, pattern, query, page, onlyMatches]);
  // The last answer stays while the next one loads, so the list does not blink away on every page or letter.
  const data = result?.data;
  // Fresh: the answer in hand is for exactly what is written, and it is an answer, not a failure.
  const fresh = result?.key === key && pattern === draft && Boolean(data);
  const failure = result?.key === key ? result.error : undefined;
  // The server names a search it refuses; that is said at the search, and the pattern is not at fault.
  const searchError = failure?.startsWith('Invalid search') ? failure : undefined;
  const loadError = searchError ? undefined : failure;

  useEffect(() => {
    const controller = new AbortController();
    void loadTitles(
      channelId,
      { pattern, search: query, page, only_matching: onlyMatches },
      controller.signal,
    )
      .then(titles => {
        if (!controller.signal.aborted) setResult({ key, data: titles });
      })
      .catch(caught => {
        if (!controller.signal.aborted)
          setResult({ key, error: errorMessage(caught, 'Could not load the titles') });
      });
    return () => controller.abort();
  }, [channelId, pattern, query, page, onlyMatches, key]);

  // What is written right now, for answers that arrive after an await.
  const written = useRef(draft);
  useEffect(() => {
    written.current = draft;
  }, [draft]);

  const dirty = draft !== stored;
  // Archived videos the filter matches in the whole scope: applying it deletes exactly these.
  const doomed = data?.archived_matches ?? 0;
  const pages = data ? Math.max(1, Math.ceil(data.found / data.page_size)) : 1;

  async function saveAndApply() {
    if (busy || loadError || !draft || !fresh || doomed === 0) return;
    const confirmedPattern = draft;
    setApplyError('');
    setApplyResult('');
    // The editor and the buttons rest from here on: the confirmation and the save are for this pattern.
    setApplying(true);
    try {
      await confirmAndApply(confirmedPattern);
    } finally {
      setApplying(false);
    }
  }

  async function confirmAndApply(confirmedPattern: string) {
    let targets: Target[];
    let matching: number;
    try {
      // The confirmation names every video of the scope, not only the page in view.
      const all = await loadTitles(channelId, { pattern: confirmedPattern, targets: true });
      targets = all.targets ?? [];
      matching = all.archived_matches;
    } catch (caught) {
      setApplyError(errorMessage(caught, 'Could not load the videos to delete'));
      return;
    }
    // Videos of a pattern that is no longer the one written are not offered for deletion.
    if (written.current !== confirmedPattern) return;
    if (targets.length === 0) {
      setRevision(value => value + 1);
      return;
    }
    const accepted = await confirm({
      title: `Delete ${videosText(targets.length)}?`,
      description:
        'Saves the filter, then permanently deletes these archived videos with their files and ignores them, so they are not downloaded again.' +
        (targets.length < matching
          ? ` The filter matches ${videosText(matching)}; apply it again for the rest.`
          : ''),
      details: (
        <ul className="max-h-64 divide-y overflow-auto rounded-md border text-sm">
          {targets.map(row => (
            <li key={row.id} className="flex items-baseline gap-3 px-3 py-1.5">
              <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">
                {row.title}
                {global && row.channel_name && (
                  <span className="block text-xs text-muted-foreground">{row.channel_name}</span>
                )}
              </span>
              <span className="text-muted-foreground tabular-nums">{row.published}</span>
            </li>
          ))}
        </ul>
      ),
      actionLabel: `Delete ${videosText(targets.length)}`,
      variant: 'destructive',
      icon: Trash2,
    });
    if (!accepted) return;
    setSaved('');
    try {
      if (dirty && !(await save(confirmedPattern))) return;
      const videos = targets.map(({ id, title }) => ({ id, title }));
      try {
        const { deleted, error } = await applyTitleFilter(channelId, confirmedPattern, videos);
        if (error) {
          setApplyResult(`${videosText(deleted)} confirmed deleted.`);
          setApplyError(error);
        } else {
          setApplyResult(
            deleted === videos.length
              ? `${videosText(deleted)} deleted.`
              : `${videosText(deleted)} deleted, ${number.format(videos.length - deleted)} kept because the title or the filter changed meanwhile.`,
          );
        }
      } finally {
        setRevision(value => value + 1);
        refresh();
      }
    } catch (caught) {
      setApplyError(errorMessage(caught, 'Could not apply the filter'));
    }
  }

  const titlesText = (count: number) =>
    `${number.format(count)} ${count === 1 ? 'title' : 'titles'}`;
  const channelsText = (count: number) =>
    `${number.format(count)} ${count === 1 ? 'channel' : 'channels'}`;
  return (
    <div className="grid items-start gap-5 lg:grid-cols-[minmax(0,2fr)_minmax(0,3fr)]">
      {dialog}
      {/* In Settings the pinned topic row covers the top of the page, so the card pins beneath it. */}
      <section className={`space-y-2 lg:sticky ${global ? 'lg:top-13' : 'lg:top-4'}`}>
        <h2 className="px-1 text-sm font-semibold">
          {global ? 'Global title filter' : 'Title filter'}
        </h2>
        <Card className="gap-3 p-4">
          <label htmlFor="title-filter" className="text-sm font-medium">
            {global ? 'Ignore titles matching, in every channel' : 'Ignore titles matching'}
          </label>
          <Textarea
            id="title-filter"
            className="min-h-40 w-full font-mono text-sm"
            spellCheck={false}
            autoComplete="off"
            aria-invalid={Boolean(loadError) || undefined}
            aria-describedby="title-filter-result"
            value={draft}
            disabled={busy}
            onChange={event => {
              setDraft(event.target.value);
              setPage(1);
              setSaved('');
              setApplyResult('');
            }}
          />
          <p id="title-filter-result" role="status" className="text-sm">
            {loadError ? (
              <span className="text-destructive">{loadError}</span>
            ) : searchError ? (
              'No preview while the search cannot run.'
            ) : !draft ? (
              global ? (
                'No global title filter set.'
              ) : (
                'No channel title filter set.'
              )
            ) : data && fresh ? (
              <>
                Matches <strong className="tabular-nums">{number.format(data.matches)}</strong> of{' '}
                {titlesText(data.total)}
                {global &&
                  ` in ${number.format(data.matching_channels)} of ${channelsText(data.channels)}`}
                .
              </>
            ) : (
              'Loading titles…'
            )}
          </p>
          <div className="flex flex-wrap items-center gap-2">
            <Button
              disabled={busy || !dirty || (Boolean(draft) && !fresh)}
              onClick={() =>
                void save(draft ? draft : null).then(ok => setSaved(ok ? 'Saved.' : ''))
              }
            >
              <Save aria-hidden="true" />
              Save Filter
            </Button>
            <Button
              variant="destructive"
              disabled={busy || Boolean(loadError) || !draft || !fresh || doomed === 0}
              onClick={() => void saveAndApply()}
            >
              <Save aria-hidden="true" />
              Save Filter &amp; Apply
            </Button>
            <Button
              variant="secondary"
              disabled={busy || !dirty}
              onClick={() => {
                setDraft(stored);
                setPage(1);
              }}
            >
              <Undo2 aria-hidden="true" />
              Revert
            </Button>
            <span className="text-sm text-muted-foreground">
              {dirty ? 'Not saved yet.' : saved}
            </span>
          </div>
          {applyResult && (
            <p role="status" className="text-sm">
              {applyResult}
            </p>
          )}
          <p className="text-sm text-muted-foreground">
            {global ? (
              'Applies in addition to each channel’s own filter. '
            ) : (
              <>
                Applies in addition to the{' '}
                <Link className="underline" to={NewRoutes.SettingsTopic('filter')}>
                  global title filter
                </Link>
                .{' '}
              </>
            )}
            A{' '}
            <a
              className="underline"
              href="https://pcre2project.github.io/pcre2/doc/pcre2pattern/"
              target="_blank"
              rel="noopener noreferrer"
            >
              PCRE2 regular expression
            </a>
            , searched anywhere in the title. Start with <code>(?i)</code> to ignore case. A
            matching new upload is ignored before download. Videos already archived stay, unless you
            apply the filter: that deletes the {videosText(doomed)} it matches in the archive.
          </p>
          {applyError && (
            <p role="alert" className="text-sm">
              {applyError}
            </p>
          )}
        </Card>
      </section>
      <section className="space-y-2">
        <PinnedSearch
          id="title-filter-search"
          belowNav={global}
          value={search}
          onChange={value => {
            setSearch(value);
            setPage(1);
          }}
          placeholder={
            !data
              ? 'Search titles'
              : global
                ? `Search ${titlesText(data.total)} and ${channelsText(data.channels)}`
                : `Search ${titlesText(data.total)} of this channel`
          }
          status={query && data && result?.key === key ? `${titlesText(data.found)} found.` : ''}
          error={searchError}
        />
        <div className="flex flex-wrap items-center justify-between gap-2 px-1">
          <h2 className="text-sm font-semibold">
            {global ? 'Titles of all channels' : 'Titles of this channel'}
          </h2>
          <label className="flex items-center gap-2 text-sm pointer-coarse:min-h-11">
            <Switch
              checked={onlyMatches}
              onCheckedChange={checked => {
                setOnlyMatches(checked);
                setPage(1);
              }}
            />
            Only matching
          </label>
        </div>
        {loadError || searchError ? null : !data ? (
          <Card className="px-4 py-2 text-sm text-muted-foreground">
            <p role="status">Loading titles…</p>
          </Card>
        ) : data.rows.length === 0 ? (
          <Card className="px-4 py-2 text-sm text-muted-foreground">
            {query
              ? 'No titles found.'
              : onlyMatches
                ? 'No title matches.'
                : global
                  ? 'No videos yet.'
                  : 'This channel has no videos yet.'}
          </Card>
        ) : (
          <Card className="gap-0 py-0">
            <ul className="divide-y">
              {data.rows.map(row => (
                <li
                  key={row.id}
                  className={`flex flex-wrap items-baseline gap-x-3 gap-y-1 px-4 py-2 text-sm ${row.match ? 'bg-destructive/10' : ''}`}
                >
                  <span className="min-w-0 flex-1 basis-64 [overflow-wrap:anywhere]">
                    {row.match && row.match[1] > row.match[0] ? (
                      <>
                        {row.title.slice(0, row.match[0])}
                        <mark className="rounded-sm bg-destructive/30 px-0.5 text-foreground">
                          {row.title.slice(row.match[0], row.match[1])}
                        </mark>
                        {row.title.slice(row.match[1])}
                      </>
                    ) : (
                      row.title
                    )}
                    {global && (
                      <span className="block text-xs text-muted-foreground">
                        {row.channel_indexed ? (
                          <Link
                            className="underline-offset-4 hover:underline"
                            to={NewRoutes.Channel(row.channel_id)}
                          >
                            {row.channel_name || row.channel_id}
                          </Link>
                        ) : (
                          row.channel_name || row.channel_id || 'Unknown channel'
                        )}
                      </span>
                    )}
                  </span>
                  {row.match && <Badge variant="destructive">Matches</Badge>}
                  <Badge variant={row.status === 'archived' ? 'secondary' : 'outline'}>
                    {row.status === 'archived'
                      ? 'Archived'
                      : downloadStatusLabel({
                          status: row.status,
                          ignore_reason: row.ignore_reason ?? undefined,
                        })}
                  </Badge>
                  <span className="text-muted-foreground tabular-nums">{row.published}</span>
                </li>
              ))}
            </ul>
          </Card>
        )}
        {data && !loadError && data.found > data.page_size && (
          <nav
            aria-label="Title pages"
            className="flex flex-wrap items-center justify-between gap-2 px-1 text-sm text-muted-foreground"
          >
            <span className="tabular-nums" role="status">
              {number.format((data.page - 1) * data.page_size + 1)}–
              {number.format(Math.min(data.found, data.page * data.page_size))} of{' '}
              {number.format(data.found)}
            </span>
            <div className="flex gap-1">
              <Button
                variant="secondary"
                disabled={data.page <= 1}
                onClick={() => setPage(data.page - 1)}
              >
                <ChevronLeft aria-hidden="true" />
                Previous
              </Button>
              <Button
                variant="secondary"
                disabled={data.page >= pages}
                onClick={() => setPage(data.page + 1)}
              >
                <ChevronRight aria-hidden="true" />
                Next
              </Button>
            </div>
          </nav>
        )}
      </section>
    </div>
  );
}
