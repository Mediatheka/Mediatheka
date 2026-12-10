import { Save, Trash2, Undo2 } from 'lucide-react';
import { useEffect, useState } from 'react';
import applyChannelTitleFilter from '../../api/actions/applyChannelTitleFilter';
import APIClient from '../../functions/APIClient';
import { downloadStatusLabel, type DownloadRecord } from '../lib/download';
import { assertResponse, currentResult, errorMessage, isoDate } from '../videoMetadata';
import { Badge } from '../ui/badge';
import { Button } from '../ui/button';
import { Card } from '../ui/card';
import { Switch } from '../ui/switch';
import { Textarea } from '../ui/textarea';
import { useConfirm } from './useConfirm';

type Row = {
  id: string;
  title: string;
  published: string;
  state: string;
  archived: boolean;
  match: [number, number] | null;
};

type Title = {
  id: string;
  title: string;
  published: string | null;
  match: [number, number] | null;
  status: 'archived' | 'pending' | 'ignore';
  ignore_reason: DownloadRecord['ignore_reason'] | null;
};

/**
 * A workbench for the channel's title filter: every title the server knows of this channel,
 * archived or ignored, marked live against the pattern being written.
 */
export function ChannelFilter({
  channelId,
  stored,
  pending,
  overwrite,
  refresh,
}: {
  channelId: string;
  stored: string;
  pending: boolean;
  overwrite: (field: string, value: string | null) => Promise<boolean>;
  /** Reloads the channel page's totals. */
  refresh: () => void;
}) {
  const [draft, setDraft] = useState(stored);
  const [result, setResult] = useState<{
    key: string;
    rows?: Row[];
    complete?: boolean;
    error?: string;
  }>();
  const [onlyMatches, setOnlyMatches] = useState(false);
  const [saved, setSaved] = useState('');
  const [applyResult, setApplyResult] = useState('');
  const [applyError, setApplyError] = useState('');
  const [applying, setApplying] = useState(false);
  const [revision, setRevision] = useState(0);
  const { confirm, dialog } = useConfirm();
  const busy = pending || applying;

  const key = JSON.stringify([channelId, revision, draft]);
  const current = currentResult(result, key);
  const rows = current?.rows;
  const complete = current?.complete === true;
  const loadError = current?.error;

  useEffect(() => {
    const controller = new AbortController();
    const timer = window.setTimeout(
      () => {
        void APIClient<{ rows: Title[]; complete: boolean }>(
          `/api/channel/${encodeURIComponent(channelId)}/title-filter/titles/`,
          { method: 'POST', body: { pattern: draft }, signal: controller.signal },
        )
          .then(response => {
            if (controller.signal.aborted) return;
            assertResponse(response);
            const snapshot = response.data;
            if (!Array.isArray(snapshot?.rows) || typeof snapshot.complete !== 'boolean')
              throw new Error('Invalid channel title list');
            const titles = snapshot.rows.map(item => ({
              id: item.id,
              title: item.title,
              published: item.published ? isoDate(item.published) : '',
              state:
                item.status === 'archived'
                  ? 'Archived'
                  : downloadStatusLabel({
                      status: item.status,
                      ignore_reason: item.ignore_reason ?? undefined,
                    }),
              archived: item.status === 'archived',
              match: item.match,
            }));
            setResult({
              key,
              rows: titles.sort((a, b) => b.published.localeCompare(a.published)),
              complete: snapshot.complete,
            });
          })
          .catch(caught => {
            if (!controller.signal.aborted)
              setResult({
                key,
                error: errorMessage(caught, 'Could not load the channel’s videos'),
              });
          });
      },
      draft ? 220 : 0,
    );
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [channelId, draft, key]);

  const matches = rows?.filter(row => row.match) ?? [];
  const shown = onlyMatches ? matches : (rows ?? []);
  const dirty = draft !== stored;
  // Archived videos the filter matches: applying it deletes exactly these.
  const doomed = matches.filter(row => row.archived);
  const videosText = (count: number) => `${count} ${count === 1 ? 'video' : 'videos'}`;

  async function saveAndApply() {
    if (busy || loadError || !draft || doomed.length === 0 || !complete) return;
    const targets = doomed.map(({ id, title, published }) => ({ id, title, published }));
    const confirmedPattern = draft;
    const accepted = await confirm({
      title: `Delete ${videosText(targets.length)}?`,
      description:
        'Saves the filter, then permanently deletes these archived videos with their files and ignores them, so they are not downloaded again.',
      details: (
        <ul className="max-h-64 divide-y overflow-auto rounded-md border text-sm">
          {targets.map(row => (
            <li key={row.id} className="flex items-baseline gap-3 px-3 py-1.5">
              <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">{row.title}</span>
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
    setApplying(true);
    setApplyError('');
    setApplyResult('');
    setSaved('');
    try {
      if (dirty && !(await overwrite('auto_ignore_filter', confirmedPattern))) return;
      const videos = targets.map(({ id, title }) => ({ id, title }));
      try {
        const { deleted, error } = await applyChannelTitleFilter(
          channelId,
          confirmedPattern,
          videos,
        );
        if (error) {
          setApplyResult(`${videosText(deleted)} confirmed deleted.`);
          setApplyError(error);
        } else {
          setApplyResult(
            deleted === videos.length
              ? `${videosText(deleted)} deleted.`
              : `${videosText(deleted)} deleted, ${videos.length - deleted} kept because the title or the filter changed meanwhile.`,
          );
        }
      } finally {
        setRevision(value => value + 1);
        refresh();
      }
    } catch (caught) {
      setApplyError(errorMessage(caught, 'Could not apply the filter'));
    } finally {
      setApplying(false);
    }
  }

  return (
    <div className="grid items-start gap-5 lg:grid-cols-[minmax(0,2fr)_minmax(0,3fr)]">
      {dialog}
      <section className="space-y-2 lg:sticky lg:top-4">
        <h2 className="px-1 text-sm font-semibold">Title filter</h2>
        <Card className="gap-3 p-4">
          <label htmlFor="channel-title-filter" className="text-sm font-medium">
            Ignore titles matching
          </label>
          <Textarea
            id="channel-title-filter"
            className="min-h-40 w-full font-mono text-sm"
            spellCheck={false}
            autoComplete="off"
            aria-invalid={Boolean(loadError) || undefined}
            aria-describedby="channel-title-filter-result"
            value={draft}
            disabled={busy}
            onChange={event => {
              setDraft(event.target.value);
              setSaved('');
              setApplyResult('');
            }}
          />
          <p id="channel-title-filter-result" role="status" className="text-sm">
            {loadError ? (
              <span className="text-destructive">{loadError}</span>
            ) : !draft ? (
              'No filter: nothing is ignored by title.'
            ) : rows ? (
              <>
                Matches <strong>{matches.length}</strong> of {rows.length} titles.
              </>
            ) : (
              'Loading titles…'
            )}
          </p>
          <div className="flex flex-wrap items-center gap-2">
            <Button
              disabled={busy || !dirty || (Boolean(draft) && !rows)}
              onClick={() =>
                void overwrite('auto_ignore_filter', draft ? draft : null).then(ok =>
                  setSaved(ok ? 'Saved.' : ''),
                )
              }
            >
              <Save aria-hidden="true" />
              Save Filter
            </Button>
            <Button
              variant="destructive"
              disabled={busy || Boolean(loadError) || doomed.length === 0 || !complete}
              onClick={() => void saveAndApply()}
            >
              <Save aria-hidden="true" />
              Save Filter &amp; Apply
            </Button>
            <Button variant="secondary" disabled={busy || !dirty} onClick={() => setDraft(stored)}>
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
            apply the filter: that deletes the {videosText(doomed.length)} it matches in the
            archive.
          </p>
          {current?.complete === false && (
            <p role="alert" className="text-sm">
              This channel has more titles than the list can load, so some are missing here. The
              filter can be saved, but not applied to the archive from this page.
            </p>
          )}
          {applyError && (
            <p role="alert" className="text-sm">
              {applyError}
            </p>
          )}
        </Card>
      </section>
      <section className="space-y-2">
        <div className="flex flex-wrap items-center justify-between gap-2 px-1">
          <h2 className="text-sm font-semibold">Titles of this channel</h2>
          <label className="flex items-center gap-2 text-sm pointer-coarse:min-h-11">
            <Switch checked={onlyMatches} onCheckedChange={setOnlyMatches} />
            Only matching
          </label>
        </div>
        <Card className="gap-0 py-0">
          {loadError ? null : !rows ? (
            <p role="status" className="px-4 py-2 text-sm text-muted-foreground">
              Loading titles…
            </p>
          ) : shown.length === 0 ? (
            <p className="px-4 py-2 text-sm text-muted-foreground">
              {onlyMatches ? 'No title matches.' : 'This channel has no videos yet.'}
            </p>
          ) : (
            <ul className="divide-y">
              {shown.map(row => (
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
                  </span>
                  {row.match && <Badge variant="destructive">Matches</Badge>}
                  <Badge variant={!row.archived ? 'outline' : 'secondary'}>{row.state}</Badge>
                  <span className="text-muted-foreground tabular-nums">{row.published}</span>
                </li>
              ))}
            </ul>
          )}
        </Card>
      </section>
    </div>
  );
}
