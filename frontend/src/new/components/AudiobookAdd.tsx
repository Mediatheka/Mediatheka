import { Plus, Search } from 'lucide-react';
import { useState } from 'react';
import {
  clock,
  createBook,
  createRequest,
  detailsOf,
  draftOf,
  type BookDetail,
  type DetailsDraft,
  type PartOrder,
  type Proposal,
} from '../lib/audiobooks';
import { useRowSave } from '../lib/settingsRow';
import { useLookup } from '../lib/useLookup';
import { Button } from '../ui/button';
import { NativeSelect } from '../ui/native-select';
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from '../ui/sheet';
import { Switch } from '../ui/switch';
import { Textarea } from '../ui/textarea';
import { DetailsForm, FolderPreview } from './AudiobookForm';

const sourceText = {
  video: 'One video becomes a book with one part.',
  playlist: 'The playlist becomes one book, each available video a part.',
  list: 'The videos become one book, one part each, in the order of the links.',
};

function ProposalForm({
  proposal,
  onCreated,
}: {
  proposal: Proposal;
  onCreated: (book: BookDetail) => void;
}) {
  const [draft, setDraft] = useState<DetailsDraft>(() => draftOf(proposal.details));
  const [partOrder, setPartOrder] = useState<PartOrder>(proposal.part_order);
  const [follow, setFollow] = useState(false);
  const row = useRowSave('Add Audiobook');
  const playlist = proposal.source_kind === 'playlist';
  // Shown and named in reading order; the request keeps the source's order.
  const reading = partOrder === 'reversed' ? [...proposal.parts].reverse() : proposal.parts;
  const unavailable = proposal.parts.filter(part => !part.available).length;
  return (
    <form
      className="space-y-4"
      aria-label="Proposed Audiobook"
      onSubmit={event => {
        event.preventDefault();
        void row.run(async () =>
          onCreated(
            await createBook(
              createRequest(proposal, detailsOf(draft), { part_order: partOrder, follow }),
            ),
          ),
        );
      }}
    >
      <p className="text-sm text-muted-foreground">
        {sourceText[proposal.source_kind]} From YouTube: “{proposal.youtube_title}”
        {proposal.channel_name && ` by ${proposal.channel_name}`}.
      </p>
      {!draft.author.trim() && (
        <p role="alert" className="text-sm">
          No author could be read from the YouTube title. Add one so Audiobookshelf files the book
          correctly; until then it stays out of the library.
        </p>
      )}
      <DetailsForm id="add" draft={draft} onChange={setDraft} />
      {playlist && (
        <div className="space-y-3 rounded-md border p-3">
          <div className="flex items-center justify-between gap-3">
            <label htmlFor="add-follow">
              <span className="block font-medium">Add New Videos from the Playlist</span>
              <span className="text-sm text-muted-foreground">
                They become new parts at the end of the book.
              </span>
            </label>
            <Switch id="add-follow" checked={follow} onCheckedChange={setFollow} />
          </div>
          <div className="flex flex-wrap items-center justify-between gap-3">
            <label htmlFor="add-order" className="font-medium">
              Part Order
            </label>
            <NativeSelect
              id="add-order"
              aria-describedby="add-order-help"
              value={partOrder}
              onChange={event => setPartOrder(event.target.value as PartOrder)}
            >
              <option value="playlist">As in the Playlist</option>
              <option value="reversed">Reversed</option>
            </NativeSelect>
          </div>
          <p id="add-order-help" className="text-sm text-muted-foreground">
            Use Reversed if the playlist lists the newest videos first.
          </p>
        </div>
      )}
      <FolderPreview
        source={proposal.source_kind}
        draft={draft}
        parts={reading.map(({ youtube_id, title }) => ({ youtube_id, title }))}
        initial={{ folder: proposal.folder, files: proposal.files }}
      />
      <section className="space-y-2">
        <h3 className="font-semibold">Parts ({proposal.parts.length})</h3>
        {unavailable > 0 && (
          <p className="text-sm text-muted-foreground">
            {unavailable} unavailable on YouTube; they are skipped.
          </p>
        )}
        <ol className="max-h-80 divide-y overflow-y-auto rounded-md border text-sm">
          {reading.map((part, index) => (
            <li key={part.youtube_id} className="flex items-center gap-3 px-3 py-2">
              <span className="w-8 text-right text-muted-foreground tabular-nums">{index + 1}</span>
              <span
                className={`min-w-0 flex-1 truncate ${part.available ? '' : 'text-muted-foreground italic'}`}
              >
                {part.available
                  ? (part.title ?? part.youtube_id)
                  : 'Unavailable on YouTube · Skipped'}
              </span>
              <span className="text-muted-foreground tabular-nums">
                {part.duration === null ? '' : clock(part.duration)}
              </span>
            </li>
          ))}
        </ol>
      </section>
      <Button type="submit" disabled={row.state.phase === 'saving'}>
        <Plus aria-hidden="true" /> Add
      </Button>
      {row.state.phase === 'error' && (
        <p role="alert" className="text-sm text-destructive">
          {row.state.message}
        </p>
      )}
    </form>
  );
}

/** Paste links, look them up, check the proposed details and add the book. */
export function AddSheet({
  onClose,
  onCreated,
  initialLinks = '',
}: {
  onClose: () => void;
  onCreated: (book: BookDetail) => void;
  /** Links to look up as the sheet opens. */
  initialLinks?: string;
}) {
  return (
    <Sheet open onOpenChange={open => !open && onClose()}>
      <SheetContent side="right" className="w-full overflow-y-auto sm:max-w-2xl">
        <SheetHeader>
          <SheetTitle>Add Audiobook</SheetTitle>
          <SheetDescription>
            One YouTube link per line: a video, a playlist, or several videos in reading order. Only
            the audio is downloaded.
          </SheetDescription>
        </SheetHeader>
        <AudiobookAddForm initialLinks={initialLinks} onCreated={onCreated} />
      </SheetContent>
    </Sheet>
  );
}

export function AudiobookAddForm({
  initialLinks = '',
  onCreated,
}: {
  initialLinks?: string;
  onCreated: (book: BookDetail) => void;
}) {
  const { links, setLinks, look, proposal, version, row } = useLookup(
    'Look Up',
    undefined,
    initialLinks,
  );
  return (
    <div className="space-y-6 px-4 pb-6">
      <form
        className="space-y-2"
        onSubmit={event => {
          event.preventDefault();
          void look();
        }}
      >
        <Textarea
          rows={5}
          aria-label="YouTube Links"
          placeholder={'https://www.youtube.com/watch?v=…\nhttps://www.youtube.com/watch?v=…'}
          value={links}
          onChange={event => setLinks(event.target.value)}
        />
        <Button
          type="submit"
          variant={proposal ? 'secondary' : 'default'}
          disabled={!links.trim() || row.state.phase === 'saving'}
        >
          <Search aria-hidden="true" /> Look Up
        </Button>
        {row.state.phase === 'saving' && (
          <p role="status" className="text-sm text-muted-foreground">
            Asking YouTube…
          </p>
        )}
        {row.state.phase === 'error' && (
          <p role="alert" className="text-sm text-destructive">
            {row.state.message}
          </p>
        )}
      </form>
      {proposal && <ProposalForm key={version} proposal={proposal} onCreated={onCreated} />}
    </div>
  );
}
