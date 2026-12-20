import { RefreshCw, ArrowRight } from 'lucide-react';
import { useEffect, useState, type ReactNode } from 'react';
import { Link, useLocation } from 'react-router-dom';
import humanFileSize from '../../functions/humanFileSize';
import useCanManageApp from '../../functions/useCanManageApp';
import { useAuthStore } from '../../stores/AuthDataStore';
import NewRoutes from '../routes';
import { requestJson, settingsError } from '../lib/settings';
import { barShare, validateInfo, type InfoStats } from '../lib/systemInfo';
import type { StatRecord } from '../lib/settingsStats';
import { Button } from '../ui/button';
import { Card } from '../ui/card';
import { ToggleGroup, ToggleGroupItem } from '../ui/toggle-group';

const number = new Intl.NumberFormat();
const PAGE = 30;
type ChannelSort = 'media_size' | 'doc_count' | 'duration';
const sortLabels: Record<ChannelSort, string> = {
  media_size: 'Size',
  doc_count: 'Videos',
  duration: 'Duration',
};

function Tile({ label, value, detail }: { label: string; value: ReactNode; detail?: ReactNode }) {
  return (
    <Card className="gap-1 p-4">
      <p className="text-sm text-muted-foreground">{label}</p>
      <p className="text-2xl font-semibold tabular-nums">{value}</p>
      {detail && <p className="text-xs text-muted-foreground">{detail}</p>}
    </Card>
  );
}

type Bar = { key: string; label: ReactNode; value: number; text: string };

// One series, one hue: bar length shows the measure, the text beside it carries the exact values.
function BarList({ rows, measure }: { rows: Bar[]; measure: string }) {
  const values = rows.map(row => row.value);
  return (
    <ul className="space-y-3" aria-label={`Bars show ${measure}`}>
      {rows.map(row => (
        <li
          key={row.key}
          className="grid grid-cols-[minmax(0,10rem)_1fr] items-center gap-x-3 gap-y-1 sm:grid-cols-[minmax(0,12rem)_1fr_minmax(0,14rem)]"
        >
          <span className="truncate text-sm font-medium">{row.label}</span>
          <span className="order-3 col-span-2 text-xs text-muted-foreground tabular-nums sm:order-none sm:col-span-1 sm:text-right">
            {row.text}
          </span>
          <span
            aria-hidden="true"
            title={row.text}
            className="h-2 overflow-hidden rounded-full bg-muted sm:order-first sm:col-start-2 sm:row-start-1"
          >
            <span
              className="block h-full rounded-full bg-primary"
              style={{ width: `${barShare(row.value, values)}%` }}
            />
          </span>
        </li>
      ))}
    </ul>
  );
}

function Section({
  title,
  action,
  children,
}: {
  title: string;
  action?: ReactNode;
  children: ReactNode;
}) {
  return (
    <Card className="min-w-0 gap-4 p-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="font-semibold">{title}</h3>
        {action}
      </div>
      {children}
    </Card>
  );
}

function sizeText(row: StatRecord) {
  return `${number.format(Number(row.doc_count))} · ${String(row.duration_str || '0s')} · ${humanFileSize(Number(row.media_size))}`;
}

export default function SettingsInfo() {
  const canManageApp = useCanManageApp();
  const { hash } = useLocation();
  useEffect(() => {
    // Old addresses of this page arrive with the hash; the browser's own scroll anchoring usually
    // keeps the heading in view while the sections above load.
    if (hash === '#system-information')
      document.getElementById('system-information')?.scrollIntoView({ behavior: 'instant' });
  }, [hash]);
  const auth = useAuthStore(state => state.auth);
  const [revision, setRevision] = useState(0);
  const [sort, setSort] = useState<ChannelSort>('media_size');
  const [page, setPage] = useState(1);
  const identity = JSON.stringify([revision, sort, page]);
  const [state, setState] = useState<{ identity: string; data?: InfoStats; error?: string }>();

  useEffect(() => {
    const controller = new AbortController();
    const get = (path: string) => requestJson(path, { signal: controller.signal });
    void Promise.all([
      get('/api/stats/video/'),
      get('/api/stats/channel/'),
      get('/api/stats/playlist/'),
      get('/api/stats/download/'),
      get('/api/stats/downloadhist/'),
      get(`/api/stats/biggestchannels/?order=${sort}&direction=desc&page=${page}`),
    ])
      .then(([video, channel, playlist, download, history, channels]) => {
        const data = validateInfo({ video, channel, playlist, download, history, channels });
        if (!controller.signal.aborted) setState({ identity, data });
      })
      .catch(error => {
        if (!controller.signal.aborted) setState({ identity, error: settingsError(error) });
      });
    return () => controller.abort();
  }, [identity, sort, page]);

  // Keep showing the last numbers while a refresh or a new channel order loads.
  const [shown, setShown] = useState<InfoStats>();
  if (state?.data && state.data !== shown) setShown(state.data);
  const data = state?.data ?? shown;
  const loading = state?.identity !== identity;
  const video = data?.video;

  return (
    <div className="mx-auto w-full max-w-6xl space-y-4">
      <h2 id="system-information" className="scroll-mt-16 font-semibold">
        System Information
      </h2>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-sm text-muted-foreground">
          Video, channel and playlist numbers cover the channels you follow.
        </p>
        <Button
          variant="secondary"
          disabled={loading}
          onClick={() => setRevision(value => value + 1)}
        >
          <RefreshCw aria-hidden="true" />
          {loading && data ? 'Refreshing…' : 'Refresh'}
        </Button>
      </div>
      {state?.error && !loading && <p role="alert">{state.error}</p>}
      {!data ? (
        !state?.error && <p role="status">Loading system information…</p>
      ) : (
        <>
          <div className="grid grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-6">
            <Tile
              label="Videos"
              value={number.format(Number(video!.doc_count))}
              detail={`${number.format(Number((video!.active_false as StatRecord).doc_count))} no longer on YouTube`}
            />
            <Tile
              label="Watch Time"
              // Seconds make the tile wrap; the media type rows below keep the exact value.
              value={String(video!.duration_str).replace(/ \d+s$/, '')}
            />
            <Tile label="Media Size" value={humanFileSize(Number(video!.media_size))} />
            <Tile
              label="Channels and Series"
              value={number.format(Number(data.channel.doc_count))}
              detail={`${number.format(Number(data.channel.subscribed_true))} subscribed`}
            />
            <Tile
              label="Playlists"
              value={number.format(Number(data.playlist.doc_count))}
              detail={`${number.format(Number(data.playlist.subscribed_true))} subscribed`}
            />
            <Tile
              label="Download Queue"
              value={number.format(Number(data.download.pending))}
              detail={`pending · ${number.format(Number(data.download.ignore))} ignored`}
            />
          </div>
          <div className="grid gap-4 lg:grid-cols-2">
            <Section title="Media Types">
              <BarList
                measure="media size"
                rows={(['videos', 'shorts', 'streams'] as const).map((type, index) => {
                  const row = video![`type_${type}`] as StatRecord;
                  return {
                    key: type,
                    label: ['Videos', 'Shorts', 'Live Streams'][index],
                    value: Number(row.media_size),
                    text: sizeText(row),
                  };
                })}
              />
            </Section>
            <Section title="Recent Additions">
              <p className="text-xs text-muted-foreground">
                Videos added today and the seven days before that are still in the library.
              </p>
              {data.history.length ? (
                <BarList
                  measure="media size"
                  rows={[...data.history]
                    .sort((a, b) => String(b.date).localeCompare(String(a.date)))
                    .map(row => ({
                      key: String(row.date),
                      label: <time dateTime={String(row.date)}>{String(row.date)}</time>,
                      value: Number(row.media_size),
                      text: `${number.format(Number(row.count))} · ${humanFileSize(Number(row.media_size))}`,
                    }))}
                />
              ) : (
                <p className="text-sm">Nothing added in the last eight days.</p>
              )}
            </Section>
          </div>
          <Section
            title="Channels and Series"
            action={
              <ToggleGroup
                type="single"
                aria-label="Order Channels and Series By"
                value={sort}
                onValueChange={value => {
                  if (!value) return;
                  setSort(value as ChannelSort);
                  setPage(1);
                }}
              >
                {(Object.keys(sortLabels) as ChannelSort[]).map(key => (
                  <ToggleGroupItem key={key} value={key}>
                    {sortLabels[key]}
                  </ToggleGroupItem>
                ))}
              </ToggleGroup>
            }
          >
            <BarList
              measure={sortLabels[sort].toLocaleLowerCase()}
              rows={data.channels.rows.map(row => ({
                key: String(row.id),
                label: (
                  <Link
                    className="hover:underline"
                    to={NewRoutes.Owner(String(row.id), String(row.kind))}
                  >
                    {String(row.name)} — {row.kind === 'series' ? 'Series' : 'Channel'}
                  </Link>
                ),
                value: Number(row[sort]),
                text: sizeText(row),
              }))}
            />
            {data.channels.total > PAGE && (
              <div className="flex items-center gap-3 text-sm">
                <Button variant="outline" disabled={page === 1} onClick={() => setPage(page - 1)}>
                  Previous
                </Button>
                <span>
                  Page {page} of {Math.ceil(data.channels.total / PAGE)}
                </span>
                <Button
                  variant="outline"
                  disabled={page * PAGE >= data.channels.total}
                  onClick={() => setPage(page + 1)}
                >
                  Next
                </Button>
              </div>
            )}
          </Section>
        </>
      )}
      <div className="grid gap-4 lg:grid-cols-2">
        {data && (
          <Section
            title="Download Queue"
            action={
              canManageApp && (
                <Button variant="secondary" asChild>
                  <Link to={NewRoutes.Activity}>
                    <ArrowRight aria-hidden="true" />
                    Open Activity
                  </Link>
                </Button>
              )
            }
          >
            <dl className="grid grid-cols-2 gap-x-6 gap-y-2 text-sm sm:grid-cols-3">
              {[
                ['Pending Videos', data.download.pending_videos],
                ['Pending Shorts', data.download.pending_shorts],
                ['Pending Live Streams', data.download.pending_streams],
                ['Ignored', data.download.ignore],
              ].map(([label, value]) => (
                <div key={String(label)}>
                  <dt className="text-muted-foreground">{String(label)}</dt>
                  <dd className="font-semibold tabular-nums">
                    {number.format(Number(value ?? 0))}
                  </dd>
                </div>
              ))}
            </dl>
            <p className="text-xs text-muted-foreground">
              {canManageApp ? 'Counts cover all channels.' : 'Counts cover your followed channels.'}
            </p>
          </Section>
        )}
        {/* Outside the numbers, so the version shows even while they load or fail. */}
        <Section title="Application">
          <dl className="grid grid-cols-[auto_1fr] gap-x-6 gap-y-2 text-sm">
            <dt className="text-muted-foreground">Version</dt>
            <dd className="font-medium tabular-nums">{auth?.version ?? 'unknown'}</dd>
            <dt className="text-muted-foreground">Revision</dt>
            <dd className="font-mono text-xs break-all">{auth?.revision ?? 'unknown'}</dd>
          </dl>
        </Section>
      </div>
    </div>
  );
}
