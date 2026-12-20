import { Fragment, useState } from 'react';
import { Link } from 'react-router-dom';
import type { VideoResponseType } from '../../api/loader/loadVideoById';
import type { ChannelType } from '../../pages/Channels';
import useCanManageApp from '../../functions/useCanManageApp';
import updateChannelSubscription from '../../api/actions/updateChannelSubscription';
import updateChannelFollow from '../../api/actions/updateChannelFollow';
import humanFileSize, { humanBitrate } from '../../functions/humanFileSize';
import capitalizeFirstLetter from '../../functions/capitalizeFirstLetter';
import { PlayerText } from './PlayerText';
import Routes from '../routes';
import getApiUrl from '../../configuration/getApiUrl';
import { playerMediaUrl } from '../lib/player';
import { publishedAt } from '../lib/videoMetadata';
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
import { ResponsiveButton } from './ResponsiveButton';
import VideoActions from './VideoActions';
import { Availability, SourceBadges } from './SourceBadges';
import { channelProfile, sourceOf } from '../lib/sources';

export default function VideoDetails({
  video,
  onSeek,
  onRefresh,
}: {
  video: VideoResponseType;
  onSeek: (seconds: number) => void;
  onRefresh: () => void;
}) {
  const isAdmin = useCanManageApp();
  const [expanded, setExpanded] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const channel = video.channel as ChannelType;
  const source = sourceOf(video);
  const page = source.videoUrl(video);
  const profile = channelProfile(channel);
  const subscribes = isAdmin && profile.subscribable;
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
    `Published ${publishedAt(video.published)}`,
    video.media_size != null ? humanFileSize(video.media_size) : undefined,
    resolution ? `${resolution.width}×${resolution.height}` : undefined,
  ].filter(Boolean);
  return (
    <section className="space-y-3" aria-label="Video Details">
      <div className="flex flex-col gap-2 sm:flex-row sm:flex-wrap sm:items-center sm:justify-between">
        <h1 className="text-xl font-bold tracking-tight [overflow-wrap:anywhere] md:text-2xl">
          {video.title}
        </h1>
        <VideoActions video={video} onRefresh={onRefresh} />
      </div>
      <div className="space-y-3 rounded-xl bg-muted p-4">
        {video.kind === 'film' ? (
          <p className="font-semibold [overflow-wrap:anywhere]">
            Broadcaster · {channel.channel_name}
          </p>
        ) : (
          <div className="flex items-center gap-3">
            <Link
              to={Routes.Owner(channel.channel_id, video.kind)}
              aria-label={`${channel.channel_name} ${capitalizeFirstLetter(profile.noun)}`}
              className="shrink-0"
            >
              <img
                className="size-10 rounded-full object-cover"
                src={playerMediaUrl(channel.channel_thumb_url, getApiUrl())}
                alt=""
              />
            </Link>
            <Link
              to={Routes.Owner(channel.channel_id, video.kind)}
              className="truncate font-semibold text-foreground hover:underline max-sm:flex-1"
            >
              {channel.channel_name}
            </Link>
            {!subscribes && (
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
            {subscribes && (
              <ResponsiveButton
                variant="secondary"
                className="border border-foreground/30 bg-background text-foreground hover:bg-background/70"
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
                <span>{channel.channel_subscribed ? 'Unsubscribe' : 'Subscribe'}</span>
              </ResponsiveButton>
            )}
          </div>
        )}
        {error && (
          <p role="alert" className="text-sm text-foreground">
            {error}{' '}
            <Button
              variant="default"
              onClick={() =>
                run(() =>
                  subscribes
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
        <div className="space-y-2 text-sm">
          <p className="flex flex-wrap items-center gap-x-1 font-medium">
            {meta.join(' · ')}
            <SourceBadges item={video} />
            {!!video.streams?.length && (
              <Popover>
                <PopoverTrigger asChild>
                  <Button variant="ghost" size="icon-xs" aria-label="Technical Details">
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
                            stream.bitrate ? humanBitrate(stream.bitrate) : undefined,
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
                <dt>{source.label}</dt>
                <dd>
                  {video.active &&
                    (page ? (
                      <a className="underline" href={page} target="_blank" rel="noreferrer">
                        Available
                      </a>
                    ) : (
                      'Available'
                    ))}
                  {video.active && video.available_until != null && ' '}
                  <Availability item={video} everySource />
                </dd>
                {!!video.subtitle_failures?.length && (
                  <>
                    <dt>Missing Subtitles</dt>
                    <dd>{video.subtitle_failures.join(', ')}</dd>
                  </>
                )}
              </dl>
            </>
          )}
          <Button
            variant="link"
            aria-expanded={expanded}
            size="sm"
            className="font-semibold text-foreground"
            onClick={() => setExpanded(!expanded)}
          >
            {expanded ? <ChevronUp aria-hidden="true" /> : <ChevronDown aria-hidden="true" />}
            {expanded ? 'Show Less' : 'Show More'}
          </Button>
        </div>
      </div>
    </section>
  );
}
