import { Fragment } from 'react';

export function PlayerText({
  children,
  onSeek,
}: {
  children: string;
  onSeek?: (seconds: number) => void;
}) {
  const parts = children.split(/(https?:\/\/[^\s]+|(?:\d+:)?\d{1,2}:\d{2})/g);
  return (
    <span className="whitespace-pre-wrap break-words">
      {parts.map((part, index) => {
        if (/^https?:\/\//.test(part)) {
          const url = part.match(/^(.*?)([.,!?;:]*)$/);
          const href = url?.[1] ?? part;
          return (
            <Fragment key={index}>
              <a
                className="text-foreground underline"
                href={href}
                target="_blank"
                rel="noopener noreferrer"
              >
                {href}
              </a>
              {url?.[2]}
            </Fragment>
          );
        }
        if (/^(?:\d+:)?\d{1,2}:\d{2}$/.test(part) && onSeek) {
          const time = part.split(':').map(Number);
          const seconds =
            time.length === 3 ? time[0] * 3600 + time[1] * 60 + time[2] : time[0] * 60 + time[1];
          return (
            <button
              key={index}
              type="button"
              className="text-foreground underline"
              onClick={() => onSeek(seconds)}
            >
              {part}
            </button>
          );
        }
        return part;
      })}
    </span>
  );
}
