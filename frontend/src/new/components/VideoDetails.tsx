import { Fragment, type ReactNode, useState } from 'react';
import { Link } from 'react-router-dom';
import type { VideoResponseType } from '../../api/loader/loadVideoById';
import type { ChannelType } from '../../pages/Channels';
import useCanManageApp from '../../functions/useCanManageApp';
import updateChannelSubscription from '../../api/actions/updateChannelSubscription';
import updateChannelFollow from '../../api/actions/updateChannelFollow';
import humanFileSize from '../../functions/humanFileSize';
import bitsToBytes from '../../functions/bitsToBytes';
import capitalizeFirstLetter from '../../functions/capitalizeFirstLetter';
import { PlayerText } from './PlayerText';
import Routes from '../routes';
import getApiUrl from '../../configuration/getApiUrl';
import { playerMediaUrl } from '../lib/player';
import { isoDate } from '../videoMetadata';
import {
  Info,
  UserMinus,
  UserPlus,
  BellOff,
  BellPlus,
  RotateCcw,
  ChevronUp,
  ChevronDown,
} from 'lucide-react';
import { Badge } from '../ui/badge';
import { Popover, PopoverContent, PopoverTrigger } from '../ui/popover';
import { Button } from '../ui/button';

export default function VideoDetails({
  video,
  onSeek,
  onRefresh,
  actions,
}: {
  video: VideoResponseType;
  onSeek: (seconds: number) => void;
  onRefresh: () => void;
  // The video's own actions, on the channel row's right side.
  actions?: ReactNode;
}) {
  const isAdmin = useCanManageApp();
  const [expanded, setExpanded] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const channel = video.channel as ChannelType;
  const run = async (operation: () => Promise<{ status: number; error?: { error: string } }>) => {
    setBusy(true);
    setError('');
    try {
      const response = await operation();
      if (response.status < 200 || response.status >= 300 || response.error)
        throw new Error(response.error?.error ?? `Request failed (${response.status})`);
      onRefresh();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Request failed');
    } finally {
      setBusy(false);
    }
  };
  const resolution = video.streams?.find(stream => stream.width);
  const meta = [
    `Published ${isoDate(video.published)}`,
    video.media_size != null ? humanFileSize(video.media_size) : undefined,
    resolution ? `${resolution.width}×${resolution.height}` : undefined,
  ].filter(Boolean);
  return (
    <section className="space-y-3" aria-label="Video details">
      <h1 className="text-xl font-bold tracking-tight md:text-2xl">{video.title}</h1>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex min-w-0 items-center gap-3">
          <Link
            to={Routes.Channel(channel.channel_id)}
            aria-label={`${channel.channel_name} channel`}
            className="shrink-0"
          >
            <img
              className="size-10 rounded-full object-cover"
              src={playerMediaUrl(channel.channel_thumb_url, getApiUrl())}
              alt=""
            />
          </Link>
          <Link
            to={Routes.ChannelVideo(channel.channel_id)}
            className="truncate font-semibold text-foreground hover:underline"
          >
            {channel.channel_name}
          </Link>
          {!isAdmin && (
            <Button
              variant="default"
              disabled={busy}
              onClick={() =>
                run(() => updateChannelFollow(channel.channel_id, !channel.channel_followed))
              }
            >
              {channel.channel_followed ? (
                <UserMinus aria-hidden="true" />
              ) : (
                <UserPlus aria-hidden="true" />
              )}
              {channel.channel_followed ? 'Unfollow' : 'Follow'}
            </Button>
          )}
          {isAdmin && (
            <Button
              variant="secondary"
              disabled={busy}
              onClick={() =>
                run(() =>
                  updateChannelSubscription(channel.channel_id, !channel.channel_subscribed),
                )
              }
            >
              {channel.channel_subscribed ? (
                <BellOff aria-hidden="true" />
              ) : (
                <BellPlus aria-hidden="true" />
              )}
              {channel.channel_subscribed ? 'Unsubscribe' : 'Subscribe'}
            </Button>
          )}
        </div>
        {actions}
      </div>
      {error && (
        <p role="alert" className="text-sm text-foreground">
          {error}{' '}
          <Button
            variant="default"
            onClick={() =>
              run(() =>
                isAdmin
                  ? updateChannelSubscription(channel.channel_id, !channel.channel_subscribed)
                  : updateChannelFollow(channel.channel_id, !channel.channel_followed),
              )
            }
          >
            <RotateCcw aria-hidden="true" />
            Retry
          </Button>
        </p>
      )}
      <div className="space-y-2 rounded-xl bg-muted p-4 text-sm">
        <p className="flex flex-wrap items-center gap-x-1 font-medium">
          {meta.join(' · ')}
          {!!video.streams?.length && (
            <Popover>
              <PopoverTrigger asChild>
                <Button
                  variant="ghost"
                  size="icon"
                  className="size-6"
                  aria-label="Technical details"
                >
                  <Info />
                </Button>
              </PopoverTrigger>
              <PopoverContent align="start" className="w-auto max-w-sm text-sm">
                <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1">
                  {video.streams.map(stream => (
                    <Fragment key={stream.index}>
                      <dt className="text-muted-foreground">
                        {capitalizeFirstLetter(stream.type)}
                      </dt>
                      <dd className="font-mono text-xs leading-5">
                        {[
                          stream.codec,
                          stream.width ? `${stream.width}×${stream.height}` : undefined,
                          `${humanFileSize(bitsToBytes(stream.bitrate))}/s`,
                        ]
                          .filter(Boolean)
                          .join(' · ')}
                      </dd>
                    </Fragment>
                  ))}
                  {video.media_size != null && (
                    <>
                      <dt className="text-muted-foreground">File</dt>
                      <dd className="font-mono text-xs leading-5">
                        {video.media_url.split('.').pop()?.toUpperCase()} ·{' '}
                        {humanFileSize(video.media_size)}
                      </dd>
                    </>
                  )}
                  <dt className="text-muted-foreground">ID</dt>
                  <dd className="font-mono text-xs leading-5">{video.youtube_id}</dd>
                </dl>
              </PopoverContent>
            </Popover>
          )}
        </p>
        {video.description && (
          <p className={expanded ? 'whitespace-pre-wrap' : 'line-clamp-3 whitespace-pre-wrap'}>
            <PlayerText onSeek={onSeek}>{video.description}</PlayerText>
          </p>
        )}
        {expanded && (
          <>
            {!!video.tags?.length && (
              <div className="flex flex-wrap gap-2 pt-2">
                {video.tags.map(tag => (
                  <Badge key={tag} variant="outline">
                    {tag}
                  </Badge>
                ))}
              </div>
            )}
            <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 pt-2 text-muted-foreground">
              <dt>YouTube</dt>
              <dd>
                {video.active ? (
                  <a
                    className="underline"
                    href={`https://www.youtube.com/watch?v=${video.youtube_id}`}
                    target="_blank"
                    rel="noreferrer"
                  >
                    Available
                  </a>
                ) : (
                  'No longer available'
                )}
              </dd>
              {!!video.subtitle_failures?.length && (
                <>
                  <dt>Missing subtitles</dt>
                  <dd>{video.subtitle_failures.join(', ')}</dd>
                </>
              )}
            </dl>
          </>
        )}
        <Button
          variant="link"
          aria-expanded={expanded}
          className="h-auto p-0 font-semibold text-foreground"
          onClick={() => setExpanded(!expanded)}
        >
          {expanded ? <ChevronUp aria-hidden="true" /> : <ChevronDown aria-hidden="true" />}
          {expanded ? 'Show less' : 'Show more'}
        </Button>
      </div>
    </section>
  );
}
