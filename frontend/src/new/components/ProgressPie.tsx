import { Progress } from '../ui/progress';

export function ProgressPie({
  value,
  'aria-label': label,
  'aria-valuetext': text,
}: {
  value: number;
  'aria-label': string;
  'aria-valuetext'?: string;
}) {
  if (!Number.isFinite(value)) return null;
  const percent = Math.round(Math.max(0, Math.min(100, value)));
  return (
    <div className="inline-flex shrink-0 items-center gap-2 text-xs">
      <Progress
        value={percent}
        aria-label={label}
        aria-valuetext={text}
        className="size-5 shrink-0 rounded-full border-[1.5px] border-primary bg-transparent bg-clip-content p-0.5 [&>[data-slot=progress-indicator]]:hidden"
        style={{
          backgroundImage: 'conic-gradient(var(--primary) ' + percent + '%, transparent 0)',
        }}
      />

      <span aria-hidden="true" className="font-semibold tabular-nums">
        {percent}%
      </span>
    </div>
  );
}
