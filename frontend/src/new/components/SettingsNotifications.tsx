import { useEffect, useState } from 'react';
import type { AppriseNotificationType } from '../../api/loader/loadAppriseNotification';
import { objectData, requestJson, settingsError } from '../lib/settings';
import { useRowSave } from '../lib/settingsRow';
import { Button } from '../ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from '../ui/dialog';
import { Input } from '../ui/input';
import { NativeSelect } from '../ui/native-select';
import { SettingsLoad, SettingsRow } from './SettingsRows';
import { useConfirm } from './useConfirm';

const endpoint = '/api/task/notification/';
const tasks = [
  ['update_subscribed', 'Playlist scans'],
  ['download_pending', 'Downloads'],
  ['check_reindex', 'Refresh channels and playlists'],
  ['check_video_availability', 'Check video availability'],
  ['extract_download', 'Add to download queue'],
] as const;

function validateNotifications(value: unknown): AppriseNotificationType {
  const records = objectData(value);
  if (
    !Object.values(records).every(
      item =>
        item &&
        typeof item === 'object' &&
        'urls' in item &&
        Array.isArray(item.urls) &&
        item.urls.every(url => typeof url === 'string') &&
        'title' in item &&
        typeof item.title === 'string',
    )
  )
    throw new Error('Invalid notification settings returned by server.');
  return records;
}

function AddNotification({ onSaved }: { onSaved: () => void }) {
  const [open, setOpen] = useState(false);
  const [task, setTask] = useState<string>(tasks[0][0]);
  const [url, setUrl] = useState('');
  const [shown, setShown] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');
  async function submit(test: boolean) {
    if (pending) return;
    setPending(true);
    setError('');
    setMessage('');
    try {
      const result = await requestJson<unknown>(`${endpoint}${test ? 'test/' : ''}`, {
        method: 'POST',
        body: JSON.stringify({ task_name: task, url }),
      });
      if (!test) {
        setUrl('');
        setOpen(false);
        onSaved();
        return;
      }
      const response = objectData(result);
      if (typeof response.success !== 'boolean' || typeof response.message !== 'string')
        throw new Error('Invalid notification test result.');
      if (!response.success) throw new Error(response.message);
      setMessage(response.message);
    } catch (caught) {
      setError(settingsError(caught));
    } finally {
      setPending(false);
    }
  }
  return (
    <Dialog
      open={open}
      onOpenChange={next => {
        if (pending) return;
        setUrl('');
        setShown(false);
        setError('');
        setMessage('');
        setOpen(next);
      }}
    >
      <DialogTrigger asChild>
        <Button variant="default" size="sm" aria-label="Add notification">
          Add…
        </Button>
      </DialogTrigger>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Add notification</DialogTitle>
          <DialogDescription>
            Apprise sends a message when the task completes. The URL may contain credentials.
          </DialogDescription>
        </DialogHeader>
        <form
          className="space-y-4"
          onSubmit={event => {
            event.preventDefault();
            void submit(false);
          }}
        >
          <label className="grid gap-1 text-sm">
            Completed task
            <NativeSelect value={task} onChange={event => setTask(event.target.value)}>
              {tasks.map(([name, title]) => (
                <option key={name} value={name}>
                  {title}
                </option>
              ))}
            </NativeSelect>
          </label>
          <label className="grid gap-1 text-sm">
            Apprise URL
            <Input
              type={shown ? 'text' : 'password'}
              autoComplete="off"
              required
              value={url}
              onChange={event => setUrl(event.target.value)}
            />
          </label>
          {error && (
            <p role="alert" className="text-sm">
              {error}
            </p>
          )}
          {message && (
            <p role="status" className="text-sm">
              {message}
            </p>
          )}
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => setShown(!shown)}>
              {shown ? 'Hide URL' : 'Show URL'}
            </Button>
            <Button
              type="button"
              variant="outline"
              disabled={pending || !url.trim()}
              onClick={() => void submit(true)}
            >
              Send test
            </Button>
            <Button type="submit" variant="default" disabled={pending || !url.trim()}>
              {pending ? 'Working…' : 'Save notification'}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

export function SettingsNotifications() {
  const { confirm, dialog } = useConfirm();
  const row = useRowSave('Notifications');
  const [notifications, setNotifications] = useState<AppriseNotificationType>();
  const [error, setError] = useState('');
  const [revision, setRevision] = useState(0);
  const [revealed, setRevealed] = useState(false);
  const reload = () => setRevision(value => value + 1);
  useEffect(() => {
    const controller = new AbortController();
    requestJson<unknown>(endpoint, { signal: controller.signal })
      .then(value => {
        const records = validateNotifications(value);
        if (controller.signal.aborted) return;
        setNotifications(records);
        setError('');
      })
      .catch(caught => {
        if (!controller.signal.aborted) setError(settingsError(caught));
      });
    return () => controller.abort();
  }, [revision]);
  if (error || !notifications)
    return <SettingsLoad name="notifications" error={error} retry={reload} />;
  const destinations = Object.entries(notifications).flatMap(([name, entry]) =>
    entry.urls.map(url => ({
      name,
      title: tasks.find(([task]) => task === name)?.[1] ?? entry.title,
      url,
    })),
  );
  return (
    <>
      {dialog}
      <SettingsRow
        label="Destinations"
        help="Apprise sends a message when a task completes."
        detail={destinations.length ? String(destinations.length) : 'None'}
        states={[row.state]}
      >
        {!!destinations.length && (
          <Button
            variant="outline"
            size="sm"
            aria-expanded={revealed}
            onClick={() => setRevealed(!revealed)}
          >
            {revealed ? 'Hide URLs' : 'Show URLs'}
          </Button>
        )}
        <AddNotification onSaved={() => void row.run(async () => reload())} />
      </SettingsRow>
      {destinations.map(({ name, title, url }) => (
        <div key={`${name}-${url}`} className="flex flex-wrap items-center gap-2 px-4 py-2 text-sm">
          <span className="min-w-0 flex-1 break-all">
            {title}: {revealed ? url : '••••••••'}
          </span>
          <Button
            variant="destructive"
            size="sm"
            disabled={row.state.phase === 'saving'}
            onClick={async () => {
              if (
                !(await confirm({
                  title: 'Delete notification destination?',
                  description: `Removes this destination for “${title}”.`,
                  actionLabel: 'Delete',
                }))
              )
                return;
              const removed = await row.run(
                () =>
                  requestJson(endpoint, {
                    method: 'DELETE',
                    body: JSON.stringify({ task_name: name, url }),
                  }),
                'Deleted',
              );
              if (removed) reload();
            }}
          >
            Delete
          </Button>
        </div>
      ))}
    </>
  );
}
