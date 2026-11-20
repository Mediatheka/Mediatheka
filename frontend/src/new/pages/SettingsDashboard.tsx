import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import humanFileSize from '../../functions/humanFileSize';
import { useUserConfigStore } from '../../stores/UserConfigStore';
import SettingsFrame from '../components/SettingsFrame';
import NewRoutes from '../routes';
import { requestJson, settingsError } from '../lib/settings';
import { validateStats, type StatRecord, type StatValue } from '../lib/settingsStats';
import { Card } from '../ui/card';
import { Button } from '../ui/button';

type Column = [string, string];
const media: Column[] = [
  ['name', 'Type'],
  ['doc_count', 'Count'],
  ['duration', 'Duration'],
  ['media_size', 'Media size'],
];
const collections: Column[] = [
  ['name', 'Collection'],
  ['doc_count', 'Total'],
  ['active_true', 'Active'],
  ['active_false', 'Inactive'],
  ['subscribed_true', 'Subscribed'],
  ['subscribed_false', 'Not subscribed'],
];
function Table({
  rows,
  columns,
  metric,
  sort,
  onSort,
}: {
  rows: StatRecord[];
  columns: Column[];
  metric: boolean;
  sort?: [string, boolean];
  onSort?: (key: string) => void;
}) {
  const [localSort, setLocalSort] = useState<[string, boolean]>([
    columns[0][0],
    columns[0][0] === 'date',
  ]);
  const [key, descending] = sort || localSort;
  const sorted = sort
    ? rows
    : [...rows].sort((a, b) => {
        const x = a[key],
          y = b[key];
        return (
          (typeof x === 'number' && typeof y === 'number'
            ? x - y
            : String(x).localeCompare(String(y))) * (descending ? -1 : 1)
        );
      });
  return (
    <div className="max-w-full overflow-x-auto">
      <table className="w-full text-left text-sm">
        <thead>
          <tr>
            {columns.map(([field, label]) => (
              <th
                className="whitespace-nowrap p-2"
                key={field}
                aria-sort={key === field ? (descending ? 'descending' : 'ascending') : 'none'}
              >
                <button
                  className="rounded p-1 focus-visible:outline-2"
                  onClick={() =>
                    onSort
                      ? onSort(field)
                      : setLocalSort([field, key === field ? !descending : false])
                  }
                >
                  {label} {key === field ? (descending ? '↓' : '↑') : '↕'}
                </button>
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {sorted.map((row, index) => (
            <tr className="border-t" key={String(row.id || row.name || index)}>
              {columns.map(([field]) => (
                <td className="p-2 tabular-nums" key={field}>
                  {field === 'name' && typeof row.id === 'string' ? (
                    <Link
                      className="inline-block max-w-64 break-words underline"
                      to={NewRoutes.Channel(row.id)}
                    >
                      {String(row.name)}
                    </Link>
                  ) : field === 'duration' ? (
                    String(row.duration_str || '0:00')
                  ) : field === 'media_size' && typeof row[field] === 'number' ? (
                    humanFileSize(row[field], metric)
                  ) : typeof row[field] === 'number' ? (
                    row[field].toLocaleString()
                  ) : (
                    String(row[field] ?? '—')
                  )}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
      {!rows.length && <p>No data yet.</p>}
    </div>
  );
}
function validateDashboard(value: unknown, endpoint: string) {
  const data = validateStats(value);
  const record = (item: StatValue, keys: string[]) => {
    if (
      !item ||
      Array.isArray(item) ||
      typeof item !== 'object' ||
      keys.some(key => !(key in item))
    )
      throw new Error('Statistics response is missing required fields.');
    return item;
  };
  const numeric = (item: StatValue, keys: string[]) => {
    const row = record(item, keys);
    if (keys.some(key => typeof row[key] !== 'number'))
      throw new Error('Invalid numeric statistics.');
  };
  const counts = ['doc_count', 'media_size', 'duration'];
  if (endpoint.includes('/video/')) {
    numeric(data, counts);
    const row = record(data, [
      'duration_str',
      'type_videos',
      'type_shorts',
      'type_streams',
      'active_true',
      'active_false',
    ]);
    for (const key of [
      'type_videos',
      'type_shorts',
      'type_streams',
      'active_true',
      'active_false',
    ]) {
      numeric(row[key], counts);
      record(row[key], ['duration_str']);
    }
  } else if (endpoint.includes('/biggestchannels/')) {
    numeric(data, ['total', 'page_size']);
    const row = record(data, ['data']);
    if (!Array.isArray(row.data)) throw new Error('Invalid channel statistics.');
    for (const item of row.data) {
      numeric(item, counts);
      record(item, ['id', 'name', 'duration_str']);
    }
  } else if (endpoint.includes('/downloadhist/')) {
    if (!Array.isArray(data)) throw new Error('Invalid additions statistics.');
    for (const item of data) {
      numeric(item, ['count', 'media_size']);
      const row = record(item, ['date']);
      if (typeof row.date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(row.date))
        throw new Error('Invalid additions date.');
    }
  } else if (endpoint.includes('/download/'))
    numeric(data, ['pending', 'ignore', 'pending_videos', 'pending_shorts', 'pending_streams']);
  else if (endpoint.includes('/channel/') || endpoint.includes('/playlist/'))
    numeric(data, [
      'doc_count',
      'active_true',
      'active_false',
      'subscribed_true',
      'subscribed_false',
    ]);
  return data;
}
function Group({
  title,
  endpoint,
  revision,
  children,
}: {
  title: string;
  endpoint: string;
  revision: number;
  children: (data: StatRecord | StatValue[]) => React.ReactNode;
}) {
  const [data, setData] = useState<StatRecord | StatValue[]>();
  const [error, setError] = useState('');
  const [loaded, setLoaded] = useState('');
  const identity = `${endpoint}:${revision}`;
  useEffect(() => {
    const controller = new AbortController();
    (endpoint === 'collections'
      ? Promise.all(
          ['channel', 'playlist'].map(kind =>
            requestJson(`/api/stats/${kind}/`, { signal: controller.signal }).then(value => ({
              ...(validateDashboard(value, `/api/stats/${kind}/`) as StatRecord),
              name: kind === 'channel' ? 'Channels' : 'Playlists',
            })),
          ),
        )
      : requestJson(endpoint, { signal: controller.signal })
    )
      .then(value => validateDashboard(value, endpoint))
      .then(value => {
        if (!controller.signal.aborted) {
          setData(value);
          setError('');
          setLoaded(identity);
        }
      })
      .catch(error => {
        if (!controller.signal.aborted) {
          setError(settingsError(error));
          setLoaded(identity);
        }
      });
    return () => controller.abort();
  }, [endpoint, identity]);
  return (
    <Card className="min-w-0 gap-3 p-4">
      <h3 className="font-semibold">{title}</h3>
      {loaded !== identity ? (
        <p role="status">Loading statistics…</p>
      ) : error ? (
        <p role="alert">{error}</p>
      ) : !data ? (
        <p role="status">Loading statistics…</p>
      ) : null}
      {data && <div hidden={loaded !== identity || !!error}>{children(data)}</div>}
    </Card>
  );
}
export default function SettingsDashboard() {
  const metric = useUserConfigStore(state => state.userConfig.file_size_unit === 'metric');
  const [revision, setRevision] = useState(0);
  const [sort, setSort] = useState<[string, boolean]>(['doc_count', true]);
  const [page, setPage] = useState(1);
  const table = (rows: StatRecord[], columns: Column[]) => (
    <Table rows={rows} columns={columns} metric={metric} />
  );
  return (
    <SettingsFrame title="Your archive" admin={false}>
      <Button variant="outline" onClick={() => setRevision(value => value + 1)}>
        Refresh statistics
      </Button>
      <section className="min-w-0 space-y-4">
        <h2 className="text-xl font-semibold">Library</h2>
        <p>Library statistics cover your followed channels.</p>
        <Group title="Videos and media" endpoint="/api/stats/video/" revision={revision}>
          {value => {
            const data = value as StatRecord;
            return (
              <>
                <dl className="flex flex-wrap gap-6">
                  {[
                    ['doc_count', 'Videos'],
                    ['duration_str', 'Duration'],
                    ['media_size', 'Media size'],
                  ].map(([key, label]) => (
                    <div key={key}>
                      <dt>{label}</dt>
                      <dd className="font-semibold">
                        {key === 'media_size'
                          ? humanFileSize(Number(data[key]), metric)
                          : String(data[key])}
                      </dd>
                    </div>
                  ))}
                </dl>
                <h4>Media types</h4>
                {table(
                  ['videos', 'shorts', 'streams'].map((type, i) => ({
                    ...(data[`type_${type}`] as StatRecord),
                    name: ['Videos', 'Shorts', 'Live streams'][i],
                  })),
                  media,
                )}
                <h4>Availability</h4>
                {table(
                  ['true', 'false'].map((active, i) => ({
                    ...(data[`active_${active}`] as StatRecord),
                    name: ['Active', 'Inactive'][i],
                  })),
                  media,
                )}
              </>
            );
          }}
        </Group>
        <Group title="Collections" endpoint="collections" revision={revision}>
          {data => table(data as StatRecord[], collections)}
        </Group>
      </section>
      <section className="min-w-0 space-y-4">
        <h2 className="text-xl font-semibold">Channels</h2>
        <Group
          title="Channels in your library"
          endpoint={`/api/stats/biggestchannels/?order=${sort[0]}&direction=${sort[1] ? 'desc' : 'asc'}&page=${page}`}
          revision={revision}
        >
          {value => {
            const data = value as StatRecord;
            return (
              <>
                <Table
                  rows={data.data as StatRecord[]}
                  columns={media.map(([key, label]) => [
                    key,
                    key === 'name' ? 'Channel' : key === 'doc_count' ? 'Videos' : label,
                  ])}
                  metric={metric}
                  sort={sort}
                  onSort={key => {
                    setSort([key, key === sort[0] ? !sort[1] : false]);
                    setPage(1);
                  }}
                />
                <div className="flex items-center gap-3">
                  <Button variant="outline" disabled={page === 1} onClick={() => setPage(page - 1)}>
                    Previous
                  </Button>
                  <span>
                    Page {page} of {Math.max(1, Math.ceil(Number(data.total) / 30))}
                  </span>
                  <Button
                    variant="outline"
                    disabled={page * 30 >= Number(data.total)}
                    onClick={() => setPage(page + 1)}
                  >
                    Next
                  </Button>
                </div>
              </>
            );
          }}
        </Group>
      </section>
      <section className="min-w-0 space-y-4">
        <h2 className="text-xl font-semibold">Downloads</h2>
        <Link className="underline" to={NewRoutes.Downloads}>
          Manage downloads
        </Link>
        <p>
          Administrators see the queue for all channels; other accounts see only followed channels.
          Recent additions always cover followed channels.
        </p>
        <Group title="Download queue" endpoint="/api/stats/download/" revision={revision}>
          {value => {
            const data = value as StatRecord;
            return (
              <>
                {table(
                  ['pending', 'ignore'].map((key, i) => ({
                    name: ['Pending', 'Ignored'][i],
                    count: data[key] ?? 0,
                  })),
                  [
                    ['name', 'Status'],
                    ['count', 'Count'],
                  ],
                )}
                <h4>Pending media types</h4>
                {table(
                  ['videos', 'shorts', 'streams'].map((key, i) => ({
                    name: ['Videos', 'Shorts', 'Live streams'][i],
                    count: data[`pending_${key}`],
                  })),
                  [
                    ['name', 'Type'],
                    ['count', 'Count'],
                  ],
                )}
              </>
            );
          }}
        </Group>
        <p>
          Additions still present in the library, today and the preceding seven days, in the
          application timezone. This is not a permanent download audit log.
        </p>
        <Group title="Recent additions" endpoint="/api/stats/downloadhist/" revision={revision}>
          {data => (
            <Table
              rows={data as StatRecord[]}
              columns={[
                ['date', 'Date'],
                ['count', 'Downloads'],
                ['media_size', 'Media size'],
              ]}
              metric={metric}
            />
          )}
        </Group>
      </section>
    </SettingsFrame>
  );
}
