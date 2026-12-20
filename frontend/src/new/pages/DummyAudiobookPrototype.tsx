import { Link } from 'react-router-dom';
import { useState } from 'react';
import {
  AlertTriangle,
  BookHeadphones,
  CircleCheck,
  Clock,
  Download,
  ExternalLink,
  FolderTree,
  Headphones,
  ListPlus,
  ListVideo,
  Moon,
  Pause,
  Pencil,
  Play,
  Plus,
  RotateCcw,
  RotateCw,
  Save,
  Search,
  Trash2,
} from 'lucide-react';
import { Badge } from '../ui/badge';
import { Button } from '../ui/button';
import { Input } from '../ui/input';
import { NativeSelect } from '../ui/native-select';
import { Progress } from '../ui/progress';
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from '../ui/sheet';
import { Switch } from '../ui/switch';
import { Textarea } from '../ui/textarea';
import { ToggleGroup, ToggleGroupItem } from '../ui/toggle-group';

// DRAFT — real YouTube sources, made-up download and listening states. Nothing talks to the server.
type Status = 'ready' | 'downloading' | 'queued' | 'review';
type Part = { id?: string; title: string | null; seconds: number | null };
type Source = 'video' | 'playlist' | 'list';
type Book = {
  id: string;
  cover: string;
  source: Source;
  youtubeTitle: string;
  channel: string;
  title: string;
  author: string;
  narrator?: string;
  series?: string;
  sequence?: string;
  year?: string;
  language: string;
  seconds: number;
  chapters: number;
  partCount: number;
  parts: Part[];
  position: number;
  finished: boolean;
  added: string;
  status: Status;
  progress?: number;
  follow?: boolean;
  newestFirst?: boolean;
};

const video = (
  id: string,
  youtubeTitle: string,
  channel: string,
  seconds: number,
  chapters: number,
  rest: Partial<Book> & Pick<Book, 'title' | 'author' | 'language' | 'added'>,
): Book => ({
  id,
  cover: id,
  source: 'video',
  youtubeTitle,
  channel,
  seconds,
  chapters,
  partCount: 1,
  parts: [{ id, title: youtubeTitle, seconds }],
  position: 0,
  finished: false,
  status: 'ready',
  ...rest,
});

const books: Book[] = [
  video(
    '_R55gdpgwQQ',
    'Peter Watts: Blindsight (2006) | Audiobook + Subtitles | Read by Zachary Reed',
    'wonkmonk',
    35868,
    0,
    {
      title: 'Blindsight',
      author: 'Peter Watts',
      narrator: 'Zachary Reed',
      series: 'Firefall',
      sequence: '1',
      year: '2006',
      language: 'en',
      added: '2026-12-01',
      position: 14200,
    },
  ),
  {
    ...video(
      '9rrJiPMSqxs',
      'The Count of Monte Cristo (version 3) by Alexandre DUMAS Part 1/8 | Full Audio Book',
      'LibriVox Audiobooks',
      26373 * 8,
      17 * 8,
      {
        title: 'The Count of Monte Cristo',
        author: 'Alexandre Dumas',
        narrator: 'LibriVox volunteers',
        year: '1844',
        language: 'en',
        added: '2026-12-04',
      },
    ),
    source: 'list',
    partCount: 8,
    parts: Array.from({ length: 8 }, (_, i) => ({
      id: i ? undefined : '9rrJiPMSqxs',
      title: `The Count of Monte Cristo by Alexandre Dumas Part ${i + 1}/8`,
      seconds: 26373,
    })),
  },
  video(
    '7We_HAYds5g',
    'A Sherlock Holmes Novel: The Hound of the Baskervilles Audiobook',
    'Sherlock Holmes Stories Magpie Audio',
    21376,
    15,
    {
      title: 'The Hound of the Baskervilles',
      author: 'Arthur Conan Doyle',
      series: 'Sherlock Holmes',
      sequence: '3',
      year: '1902',
      language: 'en',
      added: '2026-11-20',
      finished: true,
      position: 21376,
    },
  ),
  video(
    'XTk0iROhSOc',
    '"At the Mountains of Madness" / Lovecraft\'s Cthulhu Mythos',
    'HorrorBabble',
    17356,
    14,
    {
      title: 'At the Mountains of Madness',
      author: 'H. P. Lovecraft',
      narrator: 'Ian Gordon',
      year: '1936',
      language: 'en',
      added: '2026-11-15',
    },
  ),
  video(
    'mp6bOxVdmPU',
    'Sinister Magic - a Free Urban Fantasy Audiobook (Death Before Dragons, Book 1 -- Complete Novel!)',
    'Lindsay Buroker',
    34539,
    0,
    {
      title: 'Sinister Magic',
      author: 'Lindsay Buroker',
      series: 'Death Before Dragons',
      sequence: '1',
      language: 'en',
      added: '2026-12-08',
      position: 4100,
    },
  ),
  video(
    'HWIoDZg1VAM',
    'The War of the Worlds by H. G. Wells | Full Read-Along Audiobook | Immersive Reading',
    'LitReads Audiobooks',
    24521,
    29,
    {
      title: 'The War of the Worlds',
      author: 'H. G. Wells',
      year: '1898',
      language: 'en',
      added: '2026-10-02',
      finished: true,
      position: 24521,
    },
  ),
  video(
    'Qvef9ktBQec',
    'Pride and Prejudice by Jane Austen | Full Unabridged',
    'Librivox Library',
    37411,
    61,
    {
      title: 'Pride and Prejudice',
      author: 'Jane Austen',
      year: '1813',
      language: 'en',
      added: '2026-09-12',
    },
  ),
  video(
    'aR9-HVlYfrk',
    '"GAV AND BOB" - AN OGRYN STORY - WARHAMMER 40K',
    'A Vox in the Void',
    1256,
    9,
    {
      title: 'Gav and Bob',
      author: '',
      series: 'Warhammer 40,000',
      language: 'en',
      added: '2026-12-10',
      status: 'review',
    },
  ),
  video(
    'hQC1XDpyrx4',
    'Lovecraft’s Complete Cthulhu Mythos: Expanded Audiovisual Edition',
    'HorrorBabble',
    99004,
    19,
    {
      title: 'The Complete Cthulhu Mythos',
      author: 'H. P. Lovecraft',
      narrator: 'Ian Gordon',
      language: 'en',
      added: '2026-12-11',
      status: 'downloading',
      progress: 38,
    },
  ),
  video(
    '_M8WMFnSBqs',
    'Jules Verne - Die Reise zum Mittelpunkt der Erde / ungekürzt in Hörspielform (Hörbuch komplett)',
    'Alexander Wohnhaas',
    27786,
    44,
    {
      title: 'Die Reise zum Mittelpunkt der Erde',
      author: 'Jules Verne',
      narrator: 'Alexander Wohnhaas',
      year: '1864',
      language: 'de',
      added: '2026-11-02',
      position: 9800,
    },
  ),
  video(
    'tkaFO3MUXvc',
    'Jules Verne - in 80 Tagen um die Welt / ungekürzt in Hörspielform (Hörbuch komplett)',
    'Alexander Wohnhaas',
    24871,
    36,
    {
      title: 'In 80 Tagen um die Welt',
      author: 'Jules Verne',
      narrator: 'Alexander Wohnhaas',
      year: '1873',
      language: 'de',
      added: '2026-11-02',
    },
  ),
  video(
    'T_iOa4cKUOg',
    'Der Krieg der Welten – H. G. Wells (Science Fiction | Komplettes Hörbuch)',
    'Bookstream Hörbücher',
    29450,
    0,
    {
      title: 'Der Krieg der Welten',
      author: 'H. G. Wells',
      language: 'de',
      added: '2026-12-11',
      status: 'queued',
    },
  ),
  ...(
    [
      {
        pl: 0,
        title: 'Fall of Civilizations',
        author: 'Paul M. M. Cooper',
        narrator: 'Paul M. M. Cooper',
        language: 'en',
        count: 22,
        seconds: 225520,
        position: 0.31,
        follow: true,
        newestFirst: false,
        id: 'PLR7yrLMHm11Xv2FOeHtuhern2tYm_Yd0H',
        parts: [
          {
            id: '1whRd_c_irk',
            title: '1. Roman Britain  - The Work of Giants Crumbled',
            seconds: 3820,
          },
          {
            id: 'B965f8AcNbw',
            title: '2. The Bronze Age Collapse - Mediterranean Apocalypse',
            seconds: 3825,
          },
          {
            id: 'SnFaRXeep5Y',
            title: '3. The Mayan Collapse - Ruins Among the Trees',
            seconds: 4197,
          },
          {
            id: 'dep69ARBNpE',
            title: '4. The Greenland Vikings - Land of the Midnight Sun',
            seconds: 4942,
          },
          {
            id: 'cfmm13lrjL4',
            title: '5. The Khmer Empire - Fall of the God Kings',
            seconds: 5922,
          },
          { id: 'nCyzrie_les', title: '6. Easter Island - Where Giants Walked', seconds: 6226 },
          {
            id: 'SXNbXfA-pgM',
            title: "7. The Songhai Empire -  Africa's Age of Gold",
            seconds: 8188,
          },
          {
            id: 'cq1g8czIBJY',
            title: '8. The Sumerians - Fall of the First Cities',
            seconds: 8960,
          },
        ],
      },
      {
        pl: 1,
        title: 'Welcome to Night Vale',
        author: 'Joseph Fink & Jeffrey Cranor',
        narrator: 'Cecil Baldwin',
        language: 'en',
        count: 245,
        seconds: 387302,
        position: 0,
        follow: true,
        newestFirst: false,
        downloading: 48,
        id: 'PLQNcGmVgygljxhsB_ooCHqWVN2myXNCBh',
        parts: [
          { id: 'Ujksjzqrhys', title: '1 - Pilot', seconds: 1247 },
          { id: 'due3u22Licw', title: '2 - Glow Cloud', seconds: 1198 },
          { id: 'jAPOTuVeBJc', title: '3 - Station Management', seconds: 1234 },
          { id: 'KXDrp59tD0g', title: '4 - PTA Meeting', seconds: 1374 },
          { id: 'STw7cm3TSO8', title: '5 - The Shape in Grove Park', seconds: 1249 },
          { id: 'Xmm6izeRcos', title: '6 - The Drawbridge', seconds: 1365 },
          { id: '4ZiJ0_CAw6k', title: '7 - History Week', seconds: 1463 },
          { id: 'hpC7qMZogDY', title: '8 - The Lights in Radon Canyon', seconds: 1433 },
        ],
      },
      {
        pl: 2,
        title: 'Vox Machina',
        author: 'Critical Role',
        series: 'Critical Role',
        sequence: '1',
        language: 'en',
        count: 121,
        seconds: 1675401,
        position: 0.12,
        follow: false,
        newestFirst: false,
        id: 'PL1tiwbzkOjQz7D0l_eLJGAISVtcL7oRu_',
        parts: [
          {
            id: 'i-p9lWIhcLQ',
            title: 'Arrival at Kraghammer | Critical Role: VOX MACHINA | Episode 1',
            seconds: 11015,
          },
          {
            id: 'JTie0S_5gjE',
            title: 'Into the Greyspine Mines | Critical Role: VOX MACHINA | Episode 2',
            seconds: 10812,
          },
          {
            id: 'kpkCcb--r90',
            title: 'Strange Bedfellows | Critical Role: VOX MACHINA | Episode 3',
            seconds: 9377,
          },
          {
            id: 'kGxiZNbjwGI',
            title: 'Attack on the Duergar Warcamp | Critical Role: VOX MACHINA | Episode 4',
            seconds: 16963,
          },
          {
            id: 'u6QpXDL7E8Y',
            title: 'The Trick About Falling | Critical Role: VOX MACHINA | Episode 5',
            seconds: 11382,
          },
          {
            id: 'cemCmD27Rnc',
            title: 'Breaching the Emberhold | Critical Role: VOX MACHINA | Episode 6',
            seconds: 10620,
          },
          {
            id: 'XGs3bOX4XFQ',
            title: 'The Throne Room | Critical Role: VOX MACHINA | Episode 7',
            seconds: 14322,
          },
          {
            id: 'A14MzQxxdwM',
            title: 'Glass and Bone | Critical Role: VOX MACHINA | Episode 8',
            seconds: 10885,
          },
        ],
      },
      {
        pl: 3,
        title: 'The Mighty Nein',
        author: 'Critical Role',
        series: 'Critical Role',
        sequence: '2',
        language: 'en',
        count: 146,
        seconds: 2085662,
        position: 0,
        follow: false,
        newestFirst: false,
        queued: true,
        id: 'PL1tiwbzkOjQxD0jjAE7PsWoaCrs0EkBH2',
        parts: [
          {
            id: 'byva0hOj8CU',
            title: 'Curious Beginnings | Critical Role: THE MIGHTY NEIN | Episode 1',
            seconds: 12272,
          },
          {
            id: 'MPELLuQXVcE',
            title: 'A Show of Scrutiny | Critical Role: THE MIGHTY NEIN | Episode 2',
            seconds: 15729,
          },
          {
            id: '_Ig_s9j4MuU',
            title: 'The Midnight Chase | Critical Role: THE MIGHTY NEIN | Episode 3',
            seconds: 14368,
          },
          {
            id: 'JtJTqLSzXaM',
            title: 'Disparate Pieces | Critical Role: THE MIGHTY NEIN | Episode 4',
            seconds: 14173,
          },
          {
            id: 'm3vPWbJoBrQ',
            title: 'The Open Road | Critical Role: THE MIGHTY NEIN | Episode 5',
            seconds: 13391,
          },
          {
            id: '5DHEj9nY-wo',
            title: 'The Howling Mines | Critical Role: THE MIGHTY NEIN | Episode 6',
            seconds: 14903,
          },
          {
            id: 'JAyT10WP-cY',
            title: 'Hush | Critical Role: THE MIGHTY NEIN | Episode 7',
            seconds: 16228,
          },
          {
            id: 'dGv-_8tk8g4',
            title: 'The Gates of Zadash | Critical Role: THE MIGHTY NEIN | Episode 8',
            seconds: 13630,
          },
        ],
      },
      {
        pl: 4,
        title: 'Maximal Fire',
        author: 'Maximal Fire',
        language: 'en',
        count: 42,
        seconds: 262708,
        position: 0,
        follow: true,
        newestFirst: true,
        id: 'PL82UVANZcT11sTvTQ3yzgKTVeYOcgTpg4',
        parts: [
          {
            id: 'mvzBTfl25rA',
            title: 'NEW Warhound Titan LEAK?! Horus Heresy & Golden Demon | Maximal Fire Ep. 51',
            seconds: 5564,
          },
          { id: 'TsT1uHE4xIU', title: null, seconds: null },
          { id: 'Mowfud-pbjc', title: null, seconds: null },
          {
            id: 'diLeq8fgRGE',
            title:
              'Will EPIC 40,000 Ever Return? & Warhammer Autumn Preview | Maximal Fire Podcast Ep 50',
            seconds: 6839,
          },
          {
            id: '-D-oftWSZow',
            title: 'What’s Happening to Legions Imperialis? | Maximal Fire Podcast Ep 49',
            seconds: 6028,
          },
          {
            id: '6A1o7d7rhPQ',
            title:
              'Knight Households Deep Dive | Legions Imperialis Tactics & Tournament Guide - Maximal Fire Ep 48',
            seconds: 8294,
          },
          {
            id: '4rO-bBXvpC8',
            title:
              'Titans in Legions Imperialis: What Changed? (FAQ & Liber Strategia Explained) - Maximal Fire | Ep 47',
            seconds: 9289,
          },
          {
            id: 'SOxrzSzTR5g',
            title:
              'Ruin of the Salamanders Deep Dive – Saturnine Units hit Legions Imperialis! - Maximal Fire | Ep 46',
            seconds: 7388,
          },
        ],
      },
      {
        pl: 5,
        title: 'Neulich in Aventurien',
        author: 'DerKoali',
        series: 'Das Schwarze Auge',
        language: 'de',
        count: 67,
        seconds: 296347,
        position: 0.05,
        follow: true,
        newestFirst: true,
        id: 'PLLdgkmvSlesbrHzlXRTnPhOKRLpvsS1jZ',
        parts: [
          { id: 'rCZY2Eip8kw', title: '#67 Die Graue Gilde', seconds: 5686 },
          { id: 'WnL5SGuBNzc', title: '#66 DSA Tag', seconds: 4678 },
          {
            id: 'QHIDsPe6E6A',
            title: '#65 Göttin der Chimären Kampagne (Teil2 - Mit Spoilern)',
            seconds: 6978,
          },
          { id: 'PodJuT3fWhM', title: '#64 Göttin der Chimären Kampagne (Teil1)', seconds: 5211 },
          { id: 'P2yUUkiu6Ks', title: '#63 Achaz', seconds: 4883 },
          { id: 'W9B4yQvihsQ', title: '#62 Drachen', seconds: 4826 },
          { id: '6akybA4TB6c', title: '#61 DSA mit Kindern spielen', seconds: 4703 },
          { id: 'ajz2FxDgjUY', title: '#60 Das Spärenmodell', seconds: 5706 },
        ],
      },
    ] as const
  ).map(p => ({
    id: p.id,
    cover: p.parts.find(x => x.id && x.title)!.id,
    source: 'playlist' as const,
    youtubeTitle: p.title,
    channel: p.author,
    title: p.title,
    author: p.author,
    narrator: 'narrator' in p ? p.narrator : undefined,
    series: 'series' in p ? p.series : undefined,
    sequence: 'sequence' in p ? p.sequence : undefined,
    language: p.language,
    seconds: p.seconds,
    chapters: 0,
    partCount: p.count,
    parts: [...p.parts] as Part[],
    position: Math.round(p.position * p.seconds),
    finished: false,
    added: '2026-11-25',
    status: ('downloading' in p ? 'downloading' : 'queued' in p ? 'queued' : 'ready') as Status,
    progress: 'downloading' in p ? p.downloading : undefined,
    follow: p.follow,
    newestFirst: p.newestFirst,
  })),
];

const hours = (s: number) => {
  const total = Math.round(s / 60);
  const h = Math.floor(total / 60);
  const m = total % 60;
  return h ? `${h} h ${m} min` : `${m} min`;
};
const clock = (s: number) =>
  `${Math.floor(s / 3600)}:${String(Math.floor((s % 3600) / 60)).padStart(2, '0')}:${String(Math.floor(s % 60)).padStart(2, '0')}`;
const percent = (b: Book) => Math.round((b.position / b.seconds) * 100);
const state = (b: Book) => (b.finished ? 'finished' : b.position > 0 ? 'progress' : 'new');
const clean = (s: string) => s.replace(/[\\/:*?"<>|]/g, '').trim();
function bookPath(b: Book) {
  const name = [b.series && b.sequence ? `Vol ${b.sequence}` : '', b.year ?? '', clean(b.title)]
    .filter(Boolean)
    .join(' - ');
  const folder = `${name}${b.narrator ? ` {${clean(b.narrator)}}` : ''}`;
  return [
    '/media/audiobooks',
    clean(b.author) || 'Unknown author',
    b.series ? clean(b.series) : '',
    folder,
  ]
    .filter(Boolean)
    .join('/');
}
function fileNames(b: Book) {
  if (b.partCount === 1) return [`${clean(b.title)}.m4a`];
  const width = String(b.partCount).length;
  const shown = b.parts
    .slice(0, 3)
    .map((p, i) => `${String(i + 1).padStart(width, '0')} - ${clean(p.title ?? 'Part')}.m4a`);
  return b.partCount > 3 ? [...shown, `… ${b.partCount - 3} more`] : shown;
}

const statusBadge: Record<Status, { label: string; icon: typeof CircleCheck }> = {
  ready: { label: 'Ready', icon: CircleCheck },
  downloading: { label: 'Downloading', icon: Download },
  queued: { label: 'Queued', icon: Clock },
  review: { label: 'Needs Details', icon: AlertTriangle },
};
function StatusBadge({ book }: { book: Book }) {
  const { label, icon: Icon } = statusBadge[book.status];
  return (
    <Badge variant={book.status === 'review' ? 'destructive' : 'secondary'}>
      <Icon aria-hidden="true" /> {label}
      {book.progress !== undefined && ` ${book.progress} %`}
    </Badge>
  );
}
function Cover({ book, className = 'aspect-square w-full' }: { book: Book; className?: string }) {
  return (
    <div
      aria-hidden="true"
      className={`${className} grid shrink-0 place-items-center overflow-hidden rounded-md font-semibold text-white`}
      style={{ backgroundColor: `hsl(${(book.cover.charCodeAt(0) * 13) % 360} 35% 32%)` }}
    >
      {book.title.slice(0, 1)}
    </div>
  );
}
function Field({
  label,
  children,
  wide,
}: {
  label: string;
  children: React.ReactNode;
  wide?: boolean;
}) {
  return (
    <label className={`block space-y-1 ${wide ? 'sm:col-span-2' : ''}`}>
      <span className="text-sm font-medium">{label}</span>
      {children}
    </label>
  );
}
function sourceLabel(b: Book) {
  return b.source === 'playlist'
    ? 'YouTube Playlist'
    : b.source === 'list'
      ? 'Your List of Videos'
      : 'YouTube Video';
}

function BookForm({ book, onChange }: { book: Book; onChange: (b: Book) => void }) {
  const set = (key: keyof Book) => (e: React.ChangeEvent<HTMLInputElement>) =>
    onChange({ ...book, [key]: e.target.value || undefined });
  return (
    <div className="grid gap-3 sm:grid-cols-2">
      <Field label="Title" wide>
        <Input value={book.title} onChange={set('title')} />
      </Field>
      <Field label="Author">
        <Input value={book.author ?? ''} onChange={set('author')} aria-invalid={!book.author} />
      </Field>
      <Field label="Narrator">
        <Input value={book.narrator ?? ''} onChange={set('narrator')} />
      </Field>
      <Field label="Series">
        <Input value={book.series ?? ''} onChange={set('series')} />
      </Field>
      <div className="grid grid-cols-2 gap-3">
        <Field label="Volume">
          <Input value={book.sequence ?? ''} onChange={set('sequence')} inputMode="decimal" />
        </Field>
        <Field label="Year">
          <Input value={book.year ?? ''} onChange={set('year')} inputMode="numeric" />
        </Field>
      </div>
      <Field label="Language">
        <NativeSelect
          value={book.language}
          onChange={e => onChange({ ...book, language: e.target.value })}
        >
          <option value="en">English</option>
          <option value="de">German</option>
        </NativeSelect>
      </Field>
      <Field label="Description" wide>
        <Textarea rows={3} placeholder="Taken from the YouTube description" />
      </Field>
    </div>
  );
}

function PathPreview({ book }: { book: Book }) {
  return (
    <div className="space-y-1">
      <p className="inline-flex items-center gap-1 text-sm font-medium">
        <FolderTree className="size-4" aria-hidden="true" /> Folder
      </p>
      <pre className="overflow-x-auto rounded-md bg-muted p-2 text-xs whitespace-pre-wrap">
        {[bookPath(book) + '/', ...fileNames(book), 'cover.jpg', 'desc.txt', 'reader.txt'].join(
          '\n  ',
        )}
      </pre>
    </div>
  );
}

function Parts({ book, play }: { book: Book; play: () => void }) {
  const label =
    book.partCount > 1
      ? `Parts (${book.partCount})`
      : book.chapters
        ? `Chapters (${book.chapters})`
        : 'Parts (1)';
  const rows: Part[] =
    book.partCount > 1 || !book.chapters
      ? book.parts
      : Array.from({ length: book.chapters }, (_, i) => ({
          title: `Chapter ${i + 1}`,
          seconds: Math.round(book.seconds / book.chapters),
        }));
  const ends = rows.map((_, i) => rows.slice(0, i + 1).reduce((s, r) => s + (r.seconds ?? 0), 0));
  return (
    <section className="space-y-2">
      <h3 className="font-semibold">{label}</h3>
      <ol className="divide-y rounded-md border text-sm">
        {rows.map((c, i) => {
          const start = ends[i] - (c.seconds ?? 0);
          const done = book.position >= ends[i] && c.seconds !== null;
          const current =
            !done && book.position >= start && book.position > 0 && c.seconds !== null;
          const n = book.newestFirst ? book.partCount - i : i + 1;
          return (
            <li key={i}>
              {c.title ? (
                <button
                  type="button"
                  onClick={play}
                  className={`flex w-full items-center gap-3 px-3 py-2 text-left hover:bg-accent ${current ? 'bg-secondary font-medium' : ''}`}
                >
                  <span className="w-8 text-right text-muted-foreground tabular-nums">{n}</span>
                  <span className="flex-1 truncate">{c.title}</span>
                  {done && (
                    <CircleCheck className="size-4 text-muted-foreground" aria-label="Listened" />
                  )}
                  {current && <Headphones className="size-4" aria-label="Current" />}
                  <span className="text-muted-foreground tabular-nums">
                    {clock(c.seconds ?? 0)}
                  </span>
                </button>
              ) : (
                <p className="flex items-center gap-3 px-3 py-2 text-muted-foreground italic">
                  <span className="w-8 text-right not-italic tabular-nums">{n}</span>
                  Unavailable on YouTube · Skipped
                </p>
              )}
            </li>
          );
        })}
        {book.partCount > rows.length && (
          <li className="px-3 py-2 text-muted-foreground">… {book.partCount - rows.length} more</li>
        )}
      </ol>
    </section>
  );
}

function BookSheet({
  book: initial,
  close,
  play,
}: {
  book: Book;
  close: () => void;
  play: (b: Book) => void;
}) {
  const [book, setBook] = useState(initial);
  const [editing, setEditing] = useState(initial.status === 'review');
  return (
    <Sheet open onOpenChange={o => !o && close()}>
      <SheetContent side="right" className="w-full overflow-y-auto sm:max-w-2xl">
        <SheetHeader>
          <SheetTitle>{book.title}</SheetTitle>
          <SheetDescription>
            {book.author || 'Unknown Author'}
            {book.narrator && ` · read by ${book.narrator}`}
          </SheetDescription>
        </SheetHeader>
        <div className="space-y-6 px-4 pb-6">
          <div className="flex gap-4">
            <Cover book={book} className="size-40" />
            <dl className="grid grid-cols-[auto_1fr] content-start gap-x-3 gap-y-1 text-sm">
              <dt className="text-muted-foreground">Status</dt>
              <dd>
                <StatusBadge book={book} />
              </dd>
              <dt className="text-muted-foreground">Length</dt>
              <dd>{hours(book.seconds)}</dd>
              {book.series && (
                <>
                  <dt className="text-muted-foreground">Series</dt>
                  <dd>
                    {book.series}
                    {book.sequence && ` ${book.sequence}`}
                  </dd>
                </>
              )}
              <dt className="text-muted-foreground">Source</dt>
              <dd className="inline-flex items-center gap-1">
                {sourceLabel(book)}
                {book.source !== 'list' && ` · ${book.channel}`}
                <ExternalLink className="size-3" aria-hidden="true" />
              </dd>
              <dt className="text-muted-foreground">Added</dt>
              <dd>{book.added}</dd>
            </dl>
          </div>
          {book.status === 'review' && (
            <p role="alert" className="text-sm">
              The author could not be read from “{book.youtubeTitle}”. Add one so Audiobookshelf
              files the book correctly.
            </p>
          )}
          {state(book) === 'progress' && (
            <div className="space-y-1">
              <Progress value={percent(book)} aria-label="Listened" />
              <p className="text-sm text-muted-foreground">
                {clock(book.position)} of {clock(book.seconds)} · {percent(book)} %
              </p>
            </div>
          )}
          <div className="flex flex-wrap gap-2">
            <Button onClick={() => play(book)} disabled={book.status !== 'ready'}>
              <Play aria-hidden="true" />
              {state(book) === 'progress' ? 'Resume' : book.finished ? 'Listen Again' : 'Play'}
            </Button>
            <Button variant="secondary">
              <CircleCheck aria-hidden="true" />{' '}
              {book.finished ? 'Mark Unfinished' : 'Mark Finished'}
            </Button>
            <Button variant="secondary" onClick={() => setEditing(!editing)}>
              <Pencil aria-hidden="true" /> Edit Details
            </Button>
          </div>
          {editing && (
            <section className="space-y-4 rounded-md border p-3">
              <p className="text-sm text-muted-foreground">From YouTube: “{book.youtubeTitle}”</p>
              <BookForm book={book} onChange={setBook} />
              <PathPreview book={book} />
              <Button>
                <Save aria-hidden="true" /> Save
              </Button>
            </section>
          )}
          {book.source === 'playlist' && (
            <div className="space-y-3 rounded-md border p-3">
              <label className="flex items-center justify-between gap-3">
                <span>
                  <span className="block font-medium">Add New Videos from the Playlist</span>
                  <span className="text-sm text-muted-foreground">
                    They become new parts at the end of the book.
                  </span>
                </span>
                <Switch defaultChecked={book.follow} />
              </label>
              <label className="flex items-center justify-between gap-3">
                <span className="font-medium">Part Order</span>
                <NativeSelect
                  aria-describedby="part-order-help"
                  defaultValue={book.newestFirst ? 'reverse' : 'playlist'}
                >
                  <option value="playlist">As in the Playlist</option>
                  <option value="reverse">Reversed</option>
                </NativeSelect>
              </label>
              <p id="part-order-help" className="text-sm text-muted-foreground">
                Use Reversed if the playlist lists the newest videos first.
              </p>
            </div>
          )}
          <Parts book={book} play={() => play(book)} />
          {book.source === 'list' && (
            <Button variant="secondary">
              <ListPlus aria-hidden="true" /> Add Videos
            </Button>
          )}
          <div className="flex flex-wrap gap-2 border-t pt-4">
            <Button variant="secondary">
              <Download aria-hidden="true" /> Download Again
            </Button>
            <Button variant="destructive">
              <Trash2 aria-hidden="true" /> Delete
            </Button>
          </div>
        </div>
      </SheetContent>
    </Sheet>
  );
}

function AddSheet({ close }: { close: () => void }) {
  const [links, setLinks] = useState('');
  const [proposal, setProposal] = useState<Book>();
  const monteCristo = books[1];
  return (
    <Sheet open onOpenChange={o => !o && close()}>
      <SheetContent side="right" className="w-full overflow-y-auto sm:max-w-2xl">
        <SheetHeader>
          <SheetTitle>Add Audiobook</SheetTitle>
          <SheetDescription>
            One YouTube link per line: a video, a playlist, or several videos in reading order. Only
            the audio is downloaded.
          </SheetDescription>
        </SheetHeader>
        <div className="space-y-6 px-4 pb-6">
          <form
            className="space-y-2"
            onSubmit={e => {
              e.preventDefault();
              setProposal({ ...monteCristo, status: 'queued', position: 0 });
            }}
          >
            <Textarea
              rows={5}
              aria-label="YouTube Links"
              placeholder={
                'https://www.youtube.com/watch?v=…  (part 1)\nhttps://www.youtube.com/watch?v=…  (part 2)\n…'
              }
              value={links}
              onChange={e => setLinks(e.target.value)}
            />
            <Button type="submit" variant="secondary">
              <Search aria-hidden="true" /> Look Up
            </Button>
          </form>
          {proposal && (
            <>
              <p className="text-sm text-muted-foreground">
                {proposal.partCount} videos become one book with {proposal.partCount} parts. Check
                the details before adding.
              </p>
              <BookForm book={proposal} onChange={setProposal} />
              <PathPreview book={proposal} />
              <Parts book={proposal} play={() => {}} />
              <Button onClick={close}>
                <Plus aria-hidden="true" /> Add
              </Button>
            </>
          )}
        </div>
      </SheetContent>
    </Sheet>
  );
}

function PlayerBar({ book }: { book: Book }) {
  const [playing, setPlaying] = useState(true);
  const [speed, setSpeed] = useState('1.25');
  const part =
    book.partCount > 1 ? `Part 7 of ${book.partCount}` : book.chapters ? 'Chapter 8' : 'Part 1';
  return (
    <div className="sticky bottom-0 z-40 -mx-4 border-t bg-background/95 px-4 py-2 backdrop-blur">
      <div className="flex flex-wrap items-center gap-3">
        <Cover book={book} className="size-12" />
        <div className="min-w-0 flex-1">
          <p className="truncate text-sm font-medium">{book.title}</p>
          <p className="truncate text-xs text-muted-foreground">
            {part} · {clock(book.position)} / {clock(book.seconds)}
          </p>
          <Progress className="mt-1 h-1" value={percent(book)} aria-label="Position" />
        </div>
        <div className="flex items-center gap-1">
          <Button variant="ghost" size="icon" aria-label="Back 30 Seconds">
            <RotateCcw aria-hidden="true" />
          </Button>
          <Button
            size="icon"
            aria-label={playing ? 'Pause' : 'Play'}
            onClick={() => setPlaying(!playing)}
          >
            {playing ? <Pause aria-hidden="true" /> : <Play aria-hidden="true" />}
          </Button>
          <Button variant="ghost" size="icon" aria-label="Forward 30 Seconds">
            <RotateCw aria-hidden="true" />
          </Button>
        </div>
        <NativeSelect aria-label="Speed" value={speed} onChange={e => setSpeed(e.target.value)}>
          {['0.8', '1.0', '1.1', '1.25', '1.5', '1.75', '2.0'].map(s => (
            <option key={s} value={s}>
              {s}×
            </option>
          ))}
        </NativeSelect>
        <Button variant="ghost" size="icon" aria-label="Sleep Timer">
          <Moon aria-hidden="true" />
        </Button>
      </div>
    </div>
  );
}

export function Component() {
  const [filter, setFilter] = useState('all');
  const [sort, setSort] = useState('recent');
  const [query, setQuery] = useState('');
  const [open, setOpen] = useState<Book>();
  const [adding, setAdding] = useState(false);
  const [playing, setPlaying] = useState<Book | undefined>(books[0]);
  const inProgress = books.filter(b => state(b) === 'progress');
  const shown = (() => {
    const q = query.toLowerCase();
    const by = {
      recent: (a: Book, b: Book) => b.added.localeCompare(a.added),
      title: (a: Book, b: Book) => a.title.localeCompare(b.title),
      author: (a: Book, b: Book) => a.author.localeCompare(b.author),
      length: (a: Book, b: Book) => b.seconds - a.seconds,
    }[sort]!;
    return books
      .filter(
        b =>
          (filter === 'all' || state(b) === filter) &&
          `${b.title} ${b.author} ${b.narrator ?? ''} ${b.series ?? ''}`.toLowerCase().includes(q),
      )
      .sort(by);
  })();
  const total = books.reduce((s, b) => s + b.seconds, 0);

  return (
    <div className="space-y-6">
      <title>Audiobook Prototype | Mediatheka</title>
      <Link to="/dummy/" className="text-sm text-primary hover:underline">
        Library Components
      </Link>
      <p
        role="note"
        className="rounded-md border border-dashed px-3 py-2 text-sm text-muted-foreground"
      >
        Prototype — the books use sample data. Playback and downloads are simulated. Changes are
        temporary.
      </p>
      <header className="flex flex-wrap items-center gap-2">
        <h1 className="text-xl font-semibold">Audiobooks</h1>
        <span className="text-sm text-muted-foreground">
          {books.length} books · {hours(total)}
        </span>
        <div className="ml-auto">
          <Button onClick={() => setAdding(true)}>
            <Plus aria-hidden="true" /> Add Audiobook
          </Button>
        </div>
      </header>
      <p className="flex flex-wrap items-center gap-2 text-sm text-muted-foreground">
        <BookHeadphones className="size-4" aria-hidden="true" />
        Books are stored in <code>/media/audiobooks/</code>. Add the same folder as a library in
        Audiobookshelf to listen there too.
      </p>
      {inProgress.length > 0 && (
        <section className="space-y-2">
          <h2 className="font-semibold">Continue Listening</h2>
          <ul className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
            {inProgress.map(b => (
              <li key={b.id} className="flex items-center gap-3 rounded-lg border p-2">
                <Cover book={b} className="size-12" />
                <button
                  type="button"
                  className="min-w-0 flex-1 text-left"
                  onClick={() => setOpen(b)}
                >
                  <p className="truncate text-sm font-medium">{b.title}</p>
                  <p className="text-xs text-muted-foreground">
                    {hours(b.seconds - b.position)} left
                  </p>
                  <Progress className="mt-1 h-1" value={percent(b)} aria-label="Listened" />
                </button>
                <Button
                  size="icon"
                  variant="ghost"
                  aria-label={`Resume ${b.title}`}
                  onClick={() => setPlaying(b)}
                >
                  <Play aria-hidden="true" />
                </Button>
              </li>
            ))}
          </ul>
        </section>
      )}
      <section className="space-y-3">
        <div className="flex flex-wrap items-center gap-2">
          <h2 className="mr-auto font-semibold">Library</h2>
          <ToggleGroup
            type="single"
            aria-label="Show"
            value={filter}
            onValueChange={v => v && setFilter(v)}
          >
            <ToggleGroupItem value="all">All</ToggleGroupItem>
            <ToggleGroupItem value="new">Not Started</ToggleGroupItem>
            <ToggleGroupItem value="progress">In Progress</ToggleGroupItem>
            <ToggleGroupItem value="finished">Finished</ToggleGroupItem>
          </ToggleGroup>
          <NativeSelect aria-label="Sort" value={sort} onChange={e => setSort(e.target.value)}>
            <option value="recent">Recently Added</option>
            <option value="title">Title</option>
            <option value="author">Author</option>
            <option value="length">Length</option>
          </NativeSelect>
          <div className="relative">
            <Search
              className="pointer-events-none absolute top-1/2 left-2 size-4 -translate-y-1/2 text-muted-foreground"
              aria-hidden="true"
            />
            <Input
              className="w-60 pl-8"
              type="search"
              aria-label="Search Audiobooks"
              placeholder="Title, author, narrator, series"
              value={query}
              onChange={e => setQuery(e.target.value)}
            />
          </div>
        </div>
        <ul className="grid grid-cols-2 gap-4 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-6">
          {shown.map(b => (
            <li key={b.id}>
              <button
                type="button"
                onClick={() => setOpen(b)}
                className="group w-full space-y-2 rounded-lg p-1 text-left focus-visible:outline-2 focus-visible:outline-ring"
              >
                <div className="relative">
                  <Cover book={b} />
                  <span className="absolute top-2 left-2 flex flex-wrap gap-1">
                    {b.status !== 'ready' && <StatusBadge book={b} />}
                    {b.finished && (
                      <Badge variant="secondary">
                        <CircleCheck aria-hidden="true" /> Finished
                      </Badge>
                    )}
                    {b.partCount > 1 && (
                      <Badge variant="secondary">
                        <ListVideo aria-hidden="true" /> {b.partCount} parts
                      </Badge>
                    )}
                  </span>
                </div>
                <div>
                  <p className="line-clamp-2 font-medium group-hover:underline">{b.title}</p>
                  <p className="line-clamp-1 text-sm text-muted-foreground">
                    {b.author || 'Unknown Author'}
                    {b.series && ` · ${b.series}${b.sequence ? ` ${b.sequence}` : ''}`}
                  </p>
                  <p className="text-sm text-muted-foreground">
                    {state(b) === 'progress'
                      ? `${hours(b.seconds - b.position)} left`
                      : hours(b.seconds)}{' '}
                    · {b.language.toUpperCase()}
                  </p>
                </div>
                {state(b) === 'progress' && <Progress value={percent(b)} aria-label="Listened" />}
                {b.status === 'downloading' && (
                  <Progress value={b.progress} aria-label="Downloaded" />
                )}
              </button>
            </li>
          ))}
        </ul>
      </section>
      {open && (
        <BookSheet
          book={open}
          close={() => setOpen(undefined)}
          play={b => (setPlaying(b), setOpen(undefined))}
        />
      )}
      {adding && <AddSheet close={() => setAdding(false)} />}
      {playing && <PlayerBar book={playing} />}
    </div>
  );
}
