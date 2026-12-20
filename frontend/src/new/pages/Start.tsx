import { ContentHeading } from '../components/ContentHeading';
import { publishedAt } from '../lib/videoMetadata';
import {
  ArrowRight,
  BookHeadphones,
  Clapperboard,
  HardDrive,
  RotateCcw,
  Shuffle,
  Sparkles,
  Timer,
  Users,
} from 'lucide-react';
import { useEffect, useState, type ReactNode } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import type { VideoType } from '../../pages/Home';
import type { ChannelType } from '../../pages/Channels';
import loadChannelList from '../../api/loader/loadChannelList';
import humanFileSize from '../../functions/humanFileSize';
import { Collection } from '../components/Collection';
import VideoCard from '../components/VideoCard';
import { useMobile } from '../lib/buttonSize';
import { VideoCollectionSkeleton } from '../components/VideoCollection';
import { duration, loadContinue, useAudiobooksFeature, type BookSummary } from '../lib/audiobooks';
import { resumeBook, useAudiobookPlayer } from '../lib/audiobookPlayer';
import { requestJson, settingsError } from '../lib/settings';
import {
  ARRIVAL_DAYS,
  anotherIndex,
  arrivalDays,
  backlogEnd,
  greeting,
  hoursText,
  localDate,
  startSummary,
  validateStart,
  yearsSince,
  type Arrival,
  type StartStats,
} from '../lib/start';
import { loadVideos } from '../lib/videoList';
import NewRoutes from '../routes';
import { Alert, AlertTitle } from '../ui/alert';
import { Button } from '../ui/button';
import { ProgressPie } from '../components/ProgressPie';
import { assertResponse, duration as clockDuration, errorMessage } from '../videoMetadata';
import { ContinueListening } from './Audiobooks';
import { countOf } from '../lib/plural';

const number = new Intl.NumberFormat();

type Load<T> = { data?: T; error: string; retry: () => void };

/** One part of the page: loads on its own, so one failure leaves the others standing, and can be retried. */
function useLoad<T>(
  load: (signal: AbortSignal) => Promise<T>,
  failure: string,
  enabled = true,
  /** Loads again whenever it changes, such as saved listening progress. */
  version: unknown = 0,
): Load<T> {
  const [attempt, setAttempt] = useState(0);
  const [state, setState] = useState<{ data?: T; error: string }>({ error: '' });
  useEffect(() => {
    if (!enabled) return;
    const controller = new AbortController();
    load(controller.signal)
      .then(data => !controller.signal.aborted && setState({ data, error: '' }))
      .catch(
        caught =>
          !controller.signal.aborted &&
          setState(previous => ({ data: previous.data, error: errorMessage(caught, failure) })),
      );
    return () => controller.abort();
    // The loader is defined inline; attempt, enabled and version are what start a new load.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [attempt, enabled, version]);
  return { ...state, retry: () => setAttempt(value => value + 1) };
}

function Failed({ error, retry }: { error: string; retry: () => void }) {
  return (
    <div className="flex items-center gap-3">
      <Alert variant="destructive">
        <AlertTitle>{error}</AlertTitle>
      </Alert>
      <Button variant="default" onClick={retry}>
        <RotateCcw aria-hidden="true" />
        Retry
      </Button>
    </div>
  );
}

function Section({ id, title, children }: { id: string; title: ReactNode; children: ReactNode }) {
  return (
    <section aria-labelledby={id} className="space-y-3">
      <h2 id={id} className="flex items-center gap-2 text-xl font-semibold">
        {title}
      </h2>
      {children}
    </section>
  );
}

/** The last card of a row: everything of that kind. @public Rendered by new-start.mjs. */
export function MoreCard({
  to,
  icon,
  title,
  detail,
}: {
  to: string;
  icon: ReactNode;
  title: string;
  detail: string;
}) {
  return (
    <Link
      to={to}
      className="group flex h-full min-h-48 flex-col items-center justify-center gap-3 rounded-xl border-2 border-dashed p-4 text-center text-muted-foreground transition-colors hover:border-primary hover:bg-primary/5 hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring motion-reduce:transition-none"
    >
      <span className="flex size-12 items-center justify-center rounded-full bg-muted group-hover:bg-primary group-hover:text-primary-foreground">
        {icon}
      </span>
      <span className="font-medium text-foreground">{title}</span>
      <span className="text-sm">{detail}</span>
      <ArrowRight
        aria-hidden="true"
        className="size-4 transition-transform group-hover:translate-x-1 motion-reduce:transition-none motion-reduce:group-hover:translate-x-0"
      />
    </Link>
  );
}

/** A new download as a small hero card: its thumbnail, blurred, is the backdrop. */
export function ArrivalCard({ video }: { video: VideoType }) {
  return (
    <Link
      to={NewRoutes.Video(video.youtube_id)}
      className="group relative flex h-full w-full overflow-hidden rounded-2xl border bg-card focus-visible:outline-2 focus-visible:outline-ring"
    >
      <img
        src={video.vid_thumb_url}
        alt=""
        className="absolute inset-0 size-full scale-110 object-cover opacity-30 blur-2xl"
      />
      <span className="relative grid w-full grid-cols-[9rem_1fr] items-center gap-4 p-3">
        <span className="relative block overflow-hidden rounded-lg shadow-md">
          <img
            src={video.vid_thumb_url}
            alt=""
            loading="lazy"
            className="aspect-video w-full object-cover transition-transform duration-500 group-hover:scale-105 motion-reduce:transition-none motion-reduce:group-hover:scale-100"
          />
          <span className="absolute right-1 bottom-1 rounded bg-black/70 px-1 text-xs text-white tabular-nums">
            {clockDuration(video.player.duration)}
          </span>
        </span>
        <span className="min-w-0 space-y-1">
          <span className="block truncate text-xs font-medium tracking-wide text-primary uppercase">
            {video.channel.channel_name}
          </span>
          <span className="line-clamp-2 leading-snug font-semibold">{video.title}</span>
          <span className="block text-sm text-muted-foreground tabular-nums">
            {publishedAt(video.published)}
          </span>
        </span>
      </span>
    </Link>
  );
}

/** Videos added per day; screen readers get each day as text. @public Rendered by new-start.mjs. */
export function Arrivals({ days }: { days: Arrival[] }) {
  const top = Math.max(1, ...days.map(day => day.count));
  const total = days.reduce((sum, day) => sum + day.count, 0);
  return (
    <figure className="w-full max-w-64 space-y-1" aria-labelledby="start-arrivals">
      <ol className="flex h-12 items-end gap-0.5">
        {days.map(({ date, count }) => (
          <li
            key={date}
            className="flex h-full flex-1 flex-col justify-end"
            title={`${date}: ${count}`}
          >
            <span className="sr-only">
              {date}: {countOf(count, 'video', 'videos')}
            </span>
            <span
              aria-hidden="true"
              className={`rounded-sm ${count ? 'bg-primary' : 'bg-muted'}`}
              style={{ height: `${Math.max(6, (100 * count) / top)}%` }}
            />
          </li>
        ))}
      </ol>
      <figcaption
        id="start-arrivals"
        className="flex justify-between gap-2 text-xs text-muted-foreground"
      >
        <span>Added in the last {countOf(days.length, 'day', 'days')}</span>
        <span className="tabular-nums">{number.format(total)}</span>
      </figcaption>
    </figure>
  );
}

function Stat({ icon, value, label }: { icon: ReactNode; value: string; label: string }) {
  return (
    <div className="flex items-center gap-3">
      <span className="flex size-10 shrink-0 items-center justify-center rounded-full bg-primary/10 text-primary">
        {icon}
      </span>
      {/* The value reads first, the term follows it on screen. */}
      <div className="flex flex-col-reverse">
        <dt className="text-sm text-muted-foreground">{label}</dt>
        <dd className="text-xl leading-none font-semibold tabular-nums">{value}</dd>
      </div>
    </div>
  );
}

/** What the archive holds and how far the account is through it. @public Rendered by new-start.mjs. */
export function ArchiveStats({ stats, today }: { stats: StartStats; today: Date }) {
  return (
    <>
      <dl className="grid grid-cols-2 gap-5">
        <Stat
          icon={<Clapperboard aria-hidden="true" className="size-5" />}
          value={number.format(stats.videos)}
          label="Videos, episodes and films"
        />
        <Stat
          icon={<Users aria-hidden="true" className="size-5" />}
          value={number.format(stats.channels)}
          label="Channels and series"
        />
        <Stat
          icon={<Timer aria-hidden="true" className="size-5" />}
          value={hoursText(stats.playtime)}
          label="Playtime"
        />
        <Stat
          icon={<HardDrive aria-hidden="true" className="size-5" />}
          value={humanFileSize(stats.size)}
          label="On disk"
        />
      </dl>
      <div className="space-y-2">
        <div className="flex flex-wrap items-center justify-between gap-2 text-sm">
          <div className="flex items-center gap-2">
            <ProgressPie value={100 * stats.watched.share} aria-label="Playtime watched" /> of the
            playtime watched
          </div>
          <span className="text-muted-foreground tabular-nums">
            {number.format(stats.watched.items)} of {countOf(stats.videos, 'item', 'items')}
          </span>
        </div>
        <p className="text-sm text-muted-foreground">
          {stats.unwatched > 0
            ? `At an hour a day, the backlog lasts until ${backlogEnd(stats.unwatched, today)}.`
            : 'Nothing left to watch.'}
        </p>
      </div>
    </>
  );
}

/** The start page: what is new, what is in progress, and the archive at a glance. */
export function Start({ introOnly = false }: { introOnly?: boolean } = {}) {
  const mobile = useMobile();
  const navigate = useNavigate();
  const audiobooks = useAudiobooksFeature(state => state.enabled === true);
  const [today] = useState(() => new Date());
  const [pick, setPick] = useState<number>();
  const [playError, setPlayError] = useState('');

  const stats = useLoad(async signal => {
    const get = (path: string) => requestJson(path, { signal });
    const [video, channel, watch, history] = await Promise.all([
      get('/api/stats/video/'),
      get('/api/stats/channel/'),
      get('/api/stats/watch/'),
      get(`/api/stats/downloadhist/?days=${ARRIVAL_DAYS - 1}`),
    ]);
    return validateStart({ video, channel, watch, history });
  }, 'Could not load the archive statistics');
  const fresh = useLoad(
    async () =>
      (await loadVideos({ sort: 'downloaded', order: 'desc', type: 'videos' })).items.slice(0, 3),
    'Could not load the fresh arrivals',
  );
  const watching = useLoad(
    async () => (await loadVideos({ watch: 'continue' })).items,
    'Could not load Continue watching',
    !introOnly,
  );
  // Listening saves progress as it goes: the cards, the time left and the summary follow it.
  const listened = useAudiobookPlayer(state => state.saved);
  const books = useLoad<BookSummary[]>(
    signal => loadContinue(signal),
    'Could not load Continue listening',
    audiobooks,
    listened,
  );
  const channels = useLoad(
    async () => {
      const response = await loadChannelList(1, null, true, undefined, undefined, 'channel,series');
      assertResponse(response);
      if (!Array.isArray(response.data?.data)) throw new Error('Channel list response missing');
      return response.data.data as ChannelType[];
    },
    'Could not load your channels',
    !introOnly,
  );
  // The oldest unwatched videos; one of them, at random, is the pick from the vault.
  const vault = useLoad(
    async () => {
      const { items } = await loadVideos({
        watch: 'unwatched',
        sort: 'published',
        order: 'asc',
        type: 'videos',
      });
      return { items, first: Math.floor(Math.random() * items.length) };
    },
    'Could not load a video from the vault',
    !introOnly,
  );
  const pool = vault.data?.items ?? [];
  const shownPick = pick ?? vault.data?.first ?? 0;
  const chosen = pool[shownPick % Math.max(1, pool.length)];

  const listening = audiobooks ? (books.data ?? []) : [];
  const left = listening.reduce(
    (sum, book) => sum + Math.max(0, book.duration - (book.progress?.listened ?? 0)),
    0,
  );
  const years = chosen ? yearsSince(chosen.published, today) : 0;
  const resume = async (book: BookSummary) => {
    setPlayError('');
    try {
      if (!(await resumeBook(book.id))) setPlayError(`Nothing of “${book.title}” can play yet.`);
    } catch (caught) {
      setPlayError(settingsError(caught));
    }
  };

  const intro = (
    <>
      {' '}
      <div className="flex flex-wrap items-end justify-between gap-6">
        <div className="space-y-1">
          <p className="text-sm text-muted-foreground tabular-nums">
            {new Intl.DateTimeFormat(undefined, { weekday: 'long' }).format(today)}{' '}
            {localDate(today)}
          </p>
          <ContentHeading title={greeting(today.getHours())} />
          {stats.data ? (
            <p className="text-muted-foreground">{startSummary(stats.data, listening.length)}</p>
          ) : (
            !stats.error && (
              <p role="status" className="text-muted-foreground">
                Loading the archive…
              </p>
            )
          )}
        </div>
        {stats.data && <Arrivals days={arrivalDays(stats.data.history)} />}
      </div>
      {stats.error && <Failed error={stats.error} retry={stats.retry} />}
      {(fresh.error || (fresh.data?.length ?? 0) > 0) && (
        <Section id="start-fresh" title="Fresh Arrivals">
          {fresh.error && <Failed error={fresh.error} retry={fresh.retry} />}
          {mobile ? (
            <Collection grid horizontalOnMobile>
              {fresh.data?.slice(0, 1).map(video => (
                <VideoCard key={video.youtube_id} video={video} refresh={fresh.retry} />
              ))}
            </Collection>
          ) : (
            <ul className="grid gap-4 md:grid-cols-2 lg:grid-cols-3">
              {fresh.data?.map((video, index) => (
                <li
                  key={video.youtube_id}
                  className={['flex', 'hidden md:flex', 'hidden lg:flex'][index]}
                >
                  <ArrivalCard video={video} />
                </li>
              ))}
            </ul>
          )}
        </Section>
      )}
    </>
  );
  if (introOnly) return <div className="space-y-10">{intro}</div>;
  return (
    <div className="space-y-10">
      <title>Mediatheka</title>
      {intro}
      {!watching.data && !watching.error && (
        <VideoCollectionSkeleton view="grid" count={2} label="Loading Continue watching…" />
      )}
      {(watching.error || (watching.data?.length ?? 0) > 0) && (
        <Section id="start-watching" title="Continue Watching">
          {watching.error && <Failed error={watching.error} retry={watching.retry} />}
          {(watching.data?.length ?? 0) > 0 && (
            <Collection grid singleRow>
              {watching.data!.slice(0, 3).map(video => (
                <VideoCard key={video.youtube_id} video={video} refresh={watching.retry} />
              ))}
              <MoreCard
                key="more"
                to={NewRoutes.Videos}
                icon={<Clapperboard aria-hidden="true" className="size-6" />}
                title="All Videos"
                detail="Browse videos"
              />
            </Collection>
          )}
        </Section>
      )}

      {playError && (
        <p role="alert" className="text-sm text-destructive">
          {playError}
        </p>
      )}
      {audiobooks && !books.data && !books.error && (
        <p role="status">Loading Continue listening…</p>
      )}
      {/* One section: a failed reload shows above the books loaded before. */}
      {audiobooks && (
        <ContinueListening
          failure={books.error && <Failed error={books.error} retry={books.retry} />}
          books={listening}
          onOpen={book => navigate(`${NewRoutes.Audiobooks}?book=${book.id}`)}
          onResume={book => void resume(book)}
          more={
            <MoreCard
              to={NewRoutes.Audiobooks}
              icon={<BookHeadphones aria-hidden="true" className="size-6" />}
              title="All Audiobooks"
              detail={`${duration(left)} left to listen`}
            />
          }
        />
      )}

      {(channels.error || (channels.data?.length ?? 0) > 0) && (
        <Section id="start-channels" title="Your Channels and Series">
          {channels.error && <Failed error={channels.error} retry={channels.retry} />}
          <ul className="flex gap-5 overflow-x-auto pb-2">
            {channels.data?.map(channel => (
              <li key={channel.channel_id} className="shrink-0">
                <HomeChannel channel={channel} />
              </li>
            ))}
          </ul>
        </Section>
      )}

      <div className="grid items-start gap-6 lg:grid-cols-2">
        {(vault.error || chosen) && (
          <section
            aria-labelledby="start-vault"
            className="space-y-4 rounded-2xl border bg-gradient-to-br from-primary/10 to-transparent p-5"
          >
            <div className="flex flex-wrap items-start justify-between gap-4">
              <div>
                <h2 id="start-vault" className="flex items-center gap-2 text-xl font-semibold">
                  <Sparkles aria-hidden="true" className="size-5 text-primary" />
                  From the Vault
                </h2>
                {chosen && (
                  <p className="text-sm text-muted-foreground">
                    Published {publishedAt(chosen.published)}
                    {years > 0 && ` — ${countOf(years, 'year', 'years')} ago`}, still unwatched.
                  </p>
                )}
              </div>
              {pool.length > 1 && (
                <Button
                  variant="secondary"
                  onClick={() => setPick(anotherIndex(pool.length, shownPick, Math.random()))}
                >
                  <Shuffle aria-hidden="true" />
                  Another one
                </Button>
              )}
            </div>
            {vault.error && <Failed error={vault.error} retry={vault.retry} />}
            {chosen && (
              <Collection grid horizontalOnMobile>
                <VideoCard key={chosen.youtube_id} video={chosen} refresh={vault.retry} />
              </Collection>
            )}
          </section>
        )}
        {stats.data && (
          <section
            aria-labelledby="start-archive"
            className="space-y-5 rounded-2xl border bg-card p-5"
          >
            <h2 id="start-archive" className="text-xl font-semibold">
              Your Archive
            </h2>
            <ArchiveStats stats={stats.data} today={today} />
          </section>
        )}
      </div>
    </div>
  );
}

export function HomeChannel({ channel }: { channel: ChannelType }) {
  return (
    <Link
      to={NewRoutes.Owner(channel.channel_id, channel.kind)}
      className="group flex w-24 flex-col items-center gap-2 text-center focus-visible:outline-2 focus-visible:outline-ring"
    >
      <img
        src={channel.channel_thumb_url}
        alt=""
        loading="lazy"
        className="size-20 rounded-full object-cover ring-2 ring-transparent ring-offset-2 ring-offset-background transition group-hover:ring-primary motion-reduce:transition-none"
      />
      <span className="line-clamp-2 text-sm">{channel.channel_name}</span>
    </Link>
  );
}
