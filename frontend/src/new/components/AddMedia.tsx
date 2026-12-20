import { useNavigate } from 'react-router-dom';
import NewRoutes from '../routes';
import { AudiobookAddForm } from './AudiobookAdd';
import { mediaAdded } from '../lib/mediaAdded';
import { useEffect, useState } from 'react';
import { Plus, BellPlus, ListPlus } from 'lucide-react';
import { Button } from '../ui/button';
import { NativeSelect } from '../ui/native-select';
import { type LibraryAdd, libraryKind, queueRequest } from '../lib/download';
import { settingsError } from '../lib/settings';
import { assertResponse } from '../videoMetadata';
import updateBulkChannelSubscriptions from '../../api/actions/updateBulkChannelSubscriptions';
import updateBulkPlaylistSubscriptions from '../../api/actions/updateBulkPlaylistSubscriptions';
import updateDownloadQueue from '../../api/actions/updateDownloadQueue';
import { Input } from '../ui/input';
import { Textarea } from '../ui/textarea';
import { Checkbox } from '../ui/checkbox';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from '../ui/dialog';
import { linkExamples, linkHelp } from '../lib/sources';

/** @public Loaded by new-activity.mjs through SSR. */
export function AddToQueueForm({
  mode = 'video',
  pending,
  onSubmit,
}: {
  mode?: string;
  pending: boolean;
  onSubmit: (request: ReturnType<typeof queueRequest>) => Promise<boolean>;
}) {
  const [text, setText] = useState('');
  const [force, setForce] = useState(false);
  const [autostart, setAutostart] = useState(false);
  const [asLibrary, setAsLibrary] = useState(false);
  const [title, setTitle] = useState('');
  const [number, setNumber] = useState('');
  const kind = mode === 'video' && libraryKind(text);
  const series = kind === 'series';
  return (
    <form
      className="space-y-4"
      onSubmit={event => {
        event.preventDefault();
        if (!text.trim()) return;
        const library: LibraryAdd | undefined =
          asLibrary && kind
            ? {
                kind,
                ...(title.trim() ? { title: title.trim() } : {}),
                ...(number ? (series ? { season: Number(number) } : { year: Number(number) }) : {}),
              }
            : undefined;
        void onSubmit(queueRequest(text, force, autostart, library)).then(success => {
          if (success) {
            setText('');
            setAsLibrary(false);
          }
        });
      }}
    >
      <Textarea
        aria-label={
          mode === 'video'
            ? 'Video, channel, or playlist URLs'
            : mode === 'channels'
              ? 'Channel IDs, URLs, or video URLs'
              : 'Playlist IDs or URLs'
        }
        placeholder={
          mode === 'playlists'
            ? 'https://www.youtube.com/playlist?list=…'
            : (mode === 'channels' ? linkExamples.channel : linkExamples.video).join('\n')
        }
        value={text}
        onChange={event => {
          setText(event.target.value);
          setTitle('');
          setNumber('');
          setAsLibrary(false);
        }}
      />
      {kind && (
        <label className="flex items-center gap-2 text-sm">
          <Checkbox checked={asLibrary} onCheckedChange={value => setAsLibrary(value === true)} />
          {series ? 'Add as series' : 'Add as film'}
        </label>
      )}
      {kind && asLibrary && (
        <div className="grid gap-3 text-sm">
          <label>
            {series ? 'Series title' : 'Film title'}
            <Input
              name="title"
              value={title}
              onChange={event => setTitle(event.target.value)}
              maxLength={300}
              placeholder={series ? 'Playlist title' : 'Video title'}
            />
          </label>
          <label>
            {series ? 'Season number' : 'Year'}
            <Input
              name="number"
              value={number}
              onChange={event => setNumber(event.target.value)}
              type="number"
              min={series ? 0 : 1000}
              max={9999}
              placeholder={series ? 'First episode’s publication year' : 'Publication year'}
            />
          </label>
        </div>
      )}
      {mode === 'video' && (
        <div className="flex flex-wrap gap-4 text-sm">
          {(
            [
              ['Re-download', force, setForce],
              ['Download right away', autostart, setAutostart],
            ] as const
          ).map(([label, value, setter]) => (
            <label key={label} className="flex items-center gap-2">
              <Checkbox checked={value} onCheckedChange={checked => setter(checked === true)} />
              {label}
            </label>
          ))}
        </div>
      )}
      <DialogFooter>
        <Button type="submit" variant="default" disabled={pending || !text.trim()}>
          {mode === 'video' ? <ListPlus aria-hidden="true" /> : <BellPlus aria-hidden="true" />}
          {mode === 'video' ? 'Add to queue' : 'Subscribe'}
        </Button>
      </DialogFooter>
    </form>
  );
}

export function AddMedia({
  audio = false,
  books = false,
  video = true,
}: {
  audio?: boolean;
  books?: boolean;
  video?: boolean;
}) {
  const navigate = useNavigate();
  const [bookMode, setBookMode] = useState<boolean>();
  const book = books && ((bookMode ?? audio) || !video);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  useEffect(() => {
    if (!notice) return;
    const timeout = setTimeout(() => setNotice(''), 4000);
    return () => clearTimeout(timeout);
  }, [notice]);
  const [mode, setMode] = useState<'video' | 'channels' | 'playlists'>('video');
  const [report, setReport] = useState('');
  const [open, setOpen] = useState(false);
  return (
    <>
      <span role="status" className="text-sm">
        {notice}
      </span>
      <Dialog
        open={open}
        onOpenChange={next => {
          if (next) {
            setBookMode(undefined);
            setReport('');
            setError('');
            setMode('video');
            setNotice('');
          }
          setOpen(next);
        }}
      >
        <DialogTrigger asChild>
          <Button variant="default">
            <Plus aria-hidden="true" /> <span className="sr-only sm:not-sr-only">Add media</span>
          </Button>
        </DialogTrigger>
        <DialogContent className="max-h-[calc(100dvh-2rem)] overflow-y-auto">
          <DialogHeader>
            <DialogTitle>Add Media</DialogTitle>
            <DialogDescription>
              {book
                ? 'Enter YouTube links in reading order. Only the audio is downloaded.'
                : mode === 'video'
                  ? linkHelp.queue
                  : mode === 'channels'
                    ? linkHelp.channels
                    : 'One YouTube playlist ID or URL per line.'}
            </DialogDescription>
          </DialogHeader>
          {books && video && (
            <label className="grid gap-1 text-sm">
              Media type
              <NativeSelect
                aria-label="Media type"
                value={book ? 'audiobook' : 'video'}
                disabled={pending}
                onChange={event => setBookMode(event.target.value === 'audiobook')}
              >
                <option value="video">Video</option>
                <option value="audiobook">Audiobook</option>
              </NativeSelect>
            </label>
          )}
          {books && (
            <div hidden={!book}>
              <AudiobookAddForm
                onCreated={created => {
                  mediaAdded('audiobook');
                  setOpen(false);
                  void navigate(NewRoutes.Audiobooks + '?book=' + created.id);
                }}
              />
            </div>
          )}
          {video && (
            <div hidden={book} onChangeCapture={() => setBookMode(false)}>
              <div className="space-y-4">
                {!report && (
                  <NativeSelect
                    aria-label="Action"
                    disabled={pending}
                    value={mode}
                    onChange={event => {
                      const action = event.target.value;
                      if (action === 'channels' || action === 'playlists' || action === 'video')
                        setMode(action);
                      setError('');
                    }}
                  >
                    <option value="video">Add to queue</option>
                    <option value="channels">Subscribe to channels</option>
                    <option value="playlists">Subscribe to playlists</option>
                  </NativeSelect>
                )}
                {error && (
                  <p role="alert" className="text-sm text-destructive">
                    {error}
                  </p>
                )}
                {report ? (
                  <p role="status">{report}</p>
                ) : (
                  <AddToQueueForm
                    mode={mode}
                    pending={pending}
                    onSubmit={async request => {
                      if (pending) return false;
                      setPending(true);
                      setError('');
                      try {
                        const response =
                          mode === 'channels'
                            ? await updateBulkChannelSubscriptions(request.youtubeIdStrings, true)
                            : mode === 'playlists'
                              ? await updateBulkPlaylistSubscriptions(
                                  request.youtubeIdStrings,
                                  true,
                                )
                              : await updateDownloadQueue(request);
                        assertResponse(response);
                        mediaAdded(mode);
                        const data = response.data;
                        if (
                          data &&
                          typeof data === 'object' &&
                          'library_message' in data &&
                          typeof data.library_message === 'string' &&
                          data.library_message
                        )
                          setReport(data.library_message);
                        else {
                          setOpen(false);
                          setNotice(
                            mode === 'video' ? 'Queue updated' : 'Subscribing in the background.',
                          );
                        }
                        return true;
                      } catch (caught) {
                        const message = settingsError(caught);
                        setError(
                          mode === 'video'
                            ? message
                            : (mode === 'channels'
                                ? 'Could not subscribe'
                                : 'Could not subscribe to the playlists') +
                                ': ' +
                                message,
                        );
                        return false;
                      } finally {
                        setPending(false);
                      }
                    }}
                  />
                )}
              </div>
            </div>
          )}
        </DialogContent>
      </Dialog>
    </>
  );
}
