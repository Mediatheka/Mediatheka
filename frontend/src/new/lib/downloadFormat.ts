// Quality presets, compiled to the one yt-dlp format string the backend stores.

/** Short side in pixels, with the long side of its 16:9 box. */
const LONG_SIDE = {
  '2160': 3840,
  '1440': 2560,
  '1080': 1920,
  '720': 1280,
  '480': 854,
  '360': 640,
} as const;

/** Real streams overshoot their nominal bitrate, 128 kbit/s AAC is listed at about 130. */
const MAX_ABR = { '128': 135, '64': 80 } as const;

export const videoQualities = [
  ['best', 'Best Available'],
  ['2160', '4K (2160p)'],
  ['1440', '2K (1440p)'],
  ['1080', '1080p'],
  ['720', '720p'],
  ['480', '480p'],
  ['360', '360p'],
] as const;
export const audioQualities = [
  ['best', 'Best Available'],
  ['128', 'Up to 128 kbit/s'],
  ['64', 'Up to 64 kbit/s'],
] as const;
export const codecChoices = [
  ['any', 'Any'],
  ['h264', 'H.264 + AAC'],
] as const;

export type FormatPreset = {
  video: (typeof videoQualities)[number][0];
  audio: (typeof audioQualities)[number][0];
  codecs: (typeof codecChoices)[number][0];
};

function videoSelector({ video, codecs }: FormatPreset): string {
  const filters = codecs === 'h264' ? ['[vcodec^=avc1]', ''] : [''];
  if (video === 'best') return group(filters.map(filter => `bv${filter}`));
  const long = LONG_SIDE[video];
  // A height limit alone would shrink portrait videos, so each orientation gets its own box.
  const boxes = [
    `[aspect_ratio>=1][width<=${long}][height<=${video}]`,
    `[aspect_ratio<1][width<=${video}][height<=${long}]`,
  ];
  // Nothing fits: the smallest one comes closest.
  return group([...filters.flatMap(filter => boxes.map(box => `bv${filter}${box}`)), 'wv']);
}

function audioSelector({ audio, codecs }: FormatPreset): string {
  const limits = audio === 'best' ? [''] : [`[abr<=${MAX_ABR[audio]}]`, ''];
  const filters = codecs === 'h264' ? ['[acodec^=mp4a]', ''] : [''];
  return group(filters.flatMap(filter => limits.map(limit => `ba${filter}${limit}`)));
}

function group(choices: string[]): string {
  return choices.length > 1 ? `(${choices.join('/')})` : choices[0];
}

/** Null is yt-dlp's own default: best video with best audio. */
export function compileFormat(preset: FormatPreset): string | null {
  if (preset.video === 'best' && preset.audio === 'best' && preset.codecs === 'any') return null;
  return `${videoSelector(preset)}+${audioSelector(preset)}/b`;
}

const presets = new Map<string | null, FormatPreset>();
for (const [video] of videoQualities)
  for (const [audio] of audioQualities)
    for (const [codecs] of codecChoices) {
      const preset = { video, audio, codecs };
      presets.set(compileFormat(preset), preset);
    }

/** The preset that produces this string; undefined for a custom string. */
export function parseFormat(format: string | null): FormatPreset | undefined {
  return presets.get(format?.trim() || null);
}
