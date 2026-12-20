import { ContentTable } from './ContentTable';
import { useState } from 'react';
import { Download, EyeOff, ListPlus, RotateCw, type LucideIcon } from 'lucide-react';
import type { VideoType } from '../../pages/Home';
import { publishedAt } from '../lib/videoMetadata';
import { duration } from '../videoMetadata';
import { Button } from '../ui/button';
import { useCoarsePointer } from '../lib/buttonSize';
import { Tooltip, TooltipTrigger, TooltipContent, TooltipProvider } from '../ui/tooltip';
import { Badge } from '../ui/badge';
import { NativeSelect } from '../ui/native-select';
import { ProgressPie } from './ProgressPie';
import { Collection, CollectionItem, CollectionImage } from './Collection';
import { CoverTypeBadge, TypeBadge } from './TypeBadge';

function Action({
  label,
  icon: Icon,
  onClick,
  pressed,
  expanded,
}: {
  label: string;
  icon: LucideIcon;
  onClick: () => void;
  pressed?: boolean;
  expanded?: boolean;
}) {
  const coarse = useCoarsePointer();
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <Button
          type="button"
          variant="secondary"
          size={coarse ? 'icon-lg' : 'icon-sm'}
          aria-label={label}
          aria-pressed={pressed}
          aria-expanded={expanded}
          onClick={onClick}
        >
          <Icon aria-hidden="true" />
        </Button>
      </TooltipTrigger>
      <TooltipContent>{label}</TooltipContent>
    </Tooltip>
  );
}

const sampleStates = ['Waiting', 'Running', 'Downloaded', 'Failed', 'Ignored'] as const;
type ActivityState = (typeof sampleStates)[number];

function activityActions(state: ActivityState, change: (next: ActivityState) => void) {
  switch (state) {
    case 'Downloaded':
      return null;
    case 'Ignored':
      return <Action label="Add to Queue" icon={ListPlus} onClick={() => change('Waiting')} />;
    case 'Failed':
      return <Action label="Retry" icon={RotateCw} onClick={() => change('Waiting')} />;
    default:
      return (
        <>
          <Action label="Ignore" icon={EyeOff} onClick={() => change('Ignored')} />
          {state === 'Waiting' && (
            <Action label="Download Now" icon={Download} onClick={() => change('Running')} />
          )}
        </>
      );
  }
}

function activityBadge(state: ActivityState) {
  return (
    <Badge
      variant={state === 'Failed' ? 'destructive' : state === 'Waiting' ? 'outline' : 'secondary'}
    >
      {state}
    </Badge>
  );
}

export function ActivityDraft({ videos }: { videos: VideoType[] }) {
  const [sample, setSample] = useState(62);
  const [states, setStates] = useState<ActivityState[]>(() => sampleStates.slice(0, videos.length));
  const rows = videos.map((video, index) => {
    const state = states[index];
    const progress = state === 'Running' ? sample : state === 'Downloaded' ? 100 : undefined;
    const actions = activityActions(state, next =>
      setStates(previous => previous.map((s, i) => (i === index ? next : s))),
    );
    return { video, state, progress, actions };
  });
  return (
    <div id="activity" className="scroll-mt-24 space-y-4">
      <p className="text-sm text-muted-foreground">
        Sample download states and progress. Changes stay in this preview.
      </p>
      <label className="flex flex-wrap items-center gap-2 text-sm font-medium">
        Selected Video State
        <NativeSelect
          value={states[0]}
          onChange={event => setStates([event.target.value as ActivityState, ...states.slice(1)])}
        >
          {sampleStates.map(state => (
            <option key={state}>{state}</option>
          ))}
        </NativeSelect>
      </label>
      <label id="progress" className="flex scroll-mt-24 items-center gap-3 text-sm font-medium">
        Download Progress
        <input
          type="range"
          min="0"
          max="100"
          value={sample}
          aria-valuetext={sample + '%'}
          className="min-w-0 flex-1 cursor-pointer accent-primary"
          onChange={event => setSample(event.target.valueAsNumber)}
        />
        <span className="w-10 text-right tabular-nums">{sample}%</span>
      </label>
      <TooltipProvider>
        {['Grid', 'List'].map(layout => {
          const grid = layout === 'Grid';
          return (
            <div className="space-y-2" key={layout}>
              <h3 className="text-xs font-medium text-muted-foreground">{layout}</h3>
              <Collection grid={grid}>
                {rows.map(({ video, state, actions }) => (
                  <CollectionItem
                    key={video.youtube_id}
                    compact={!grid}
                    media={
                      <div className="relative">
                        <CollectionImage src={video.vid_thumb_url} compact={!grid} />
                        {grid && <CoverTypeBadge type={video.vid_type} />}
                        <span
                          className={
                            'absolute right-0.5 bottom-1 rounded bg-background/95 px-1 font-medium tabular-nums ' +
                            (grid ? 'text-xs' : 'text-[10px]')
                          }
                        >
                          {duration(video.player.duration)}
                        </span>
                      </div>
                    }
                    title={<span title={video.title}>{video.title}</span>}
                    titleBadge={
                      !grid && (
                        <>
                          <TypeBadge type={video.vid_type} />
                          {activityBadge(state)}
                        </>
                      )
                    }
                    metadata={
                      <>
                        <span className="truncate">{video.channel.channel_name}</span>
                        <span className="inline-flex items-center gap-2">
                          <span aria-hidden="true">·</span>
                          <time dateTime={video.published}>{publishedAt(video.published)}</time>
                        </span>
                      </>
                    }
                    actions={
                      (grid || actions) && (
                        <div className="flex items-center gap-2">
                          {grid && activityBadge(state)}
                          {state === 'Running' && (
                            <ProgressPie aria-label="Download Progress" value={sample} />
                          )}
                          {actions && (
                            <div
                              role="group"
                              aria-label={video.title}
                              className="ml-auto flex gap-1"
                            >
                              {actions}
                            </div>
                          )}
                        </div>
                      )
                    }
                  >
                    {state === 'Failed' && (
                      <p className="text-xs text-destructive">Download timed out</p>
                    )}
                  </CollectionItem>
                ))}
              </Collection>
            </div>
          );
        })}
        <div className="space-y-2">
          <h3 className="text-xs font-medium text-muted-foreground">Table</h3>
          <ContentTable
            kind="Download"
            actionLabel="available actions"
            rows={rows.map(({ video, state, progress, actions }) => ({
              id: video.youtube_id,
              title: video.title,
              subtitle: video.channel.channel_name,
              image: video.vid_thumb_url,
              badge: <TypeBadge type={video.vid_type} />,
              columns: [
                ['Published', publishedAt(video.published), '', Date.parse(video.published)],
                [
                  'Duration',
                  duration(video.player.duration),
                  video.youtube_id,
                  video.player.duration,
                ],
                ['Status', state, state === 'Failed' ? 'Timed out' : '', state],
                [
                  'Progress',
                  progress === undefined ? (
                    '—'
                  ) : (
                    <ProgressPie aria-label="Download Progress" value={progress} />
                  ),
                  state === 'Running' ? 'Downloading' : '',
                  progress,
                ],
              ],
              actions,
              actionOrder: state === 'Waiting' ? 2 : actions ? 1 : 0,
            }))}
          />
        </div>
      </TooltipProvider>
    </div>
  );
}
