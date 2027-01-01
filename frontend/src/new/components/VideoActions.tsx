import { Circle, CircleCheck, Download, Trash2, X } from 'lucide-react';
import { useState } from 'react';
import { useNavigate } from 'react-router-dom';
import type { VideoResponseType } from '../../api/loader/loadVideoById';
import updateWatchedState from '../../api/actions/updateWatchedState';
import deleteVideo from '../../api/actions/deleteVideo';
import updateDownloadQueueStatusById from '../../api/actions/updateDownloadQueueStatusById';
import getApiUrl from '../../configuration/getApiUrl';
import { playerMediaUrl } from '../lib/player';
import { videoFileName } from '../lib/videoMetadata';
import useCanManageApp from '../../functions/useCanManageApp';
import Routes from '../routes';
import { Button } from '../ui/button';
import { ResponsiveButton } from './ResponsiveButton';
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from '../ui/alert-dialog';

function check(response: { status: number; error?: { error: string } }) {
  if (response.status < 200 || response.status >= 300 || response.error)
    throw new Error(response.error?.error ?? `Request failed (${response.status})`);
}

export default function VideoActions({
  video,
  onRefresh,
}: {
  video: VideoResponseType;
  onRefresh: () => void;
}) {
  const isAdmin = useCanManageApp();
  const navigate = useNavigate();
  const [deleted, setDeleted] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const [confirmDelete, setConfirmDelete] = useState(false);
  const run = async (action: () => Promise<void>, refresh = true) => {
    if (pending) return;
    setPending(true);
    setError('');
    try {
      await action();
      if (refresh) onRefresh();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Request failed');
    } finally {
      setPending(false);
    }
  };
  const removeAndMaybeIgnore = async (ignore: boolean) =>
    run(async () => {
      if (!deleted) {
        check(await deleteVideo(video.youtube_id));
        setDeleted(true);
      }
      if (ignore) check(await updateDownloadQueueStatusById(video.youtube_id, 'ignore-force'));
      navigate(Routes.Owner(video.channel.channel_id, video.kind));
    }, false);
  return (
    <div className="flex flex-wrap items-center gap-2">
      <Button
        variant="secondary"
        aria-pressed={video.player.watched}
        disabled={pending}
        onClick={() =>
          run(async () =>
            check(
              await updateWatchedState({
                id: video.youtube_id,
                is_watched: !video.player.watched,
              }),
            ),
          )
        }
      >
        {video.player.watched ? <CircleCheck aria-hidden="true" /> : <Circle aria-hidden="true" />}
        Watched
      </Button>
      <ResponsiveButton variant="default" className="max-sm:ml-auto" asChild>
        <a
          download={videoFileName(video.title)}
          href={playerMediaUrl(video.media_url, getApiUrl())}
        >
          <Download aria-hidden="true" />
          <span>Download File</span>
        </a>
      </ResponsiveButton>
      {isAdmin && (
        <AlertDialog
          open={confirmDelete}
          onOpenChange={open => {
            if (!pending) setConfirmDelete(open);
          }}
        >
          <AlertDialogTrigger asChild>
            <ResponsiveButton variant="destructive" disabled={pending}>
              <Trash2 aria-hidden="true" />
              <span>Delete Video</span>
            </ResponsiveButton>
          </AlertDialogTrigger>
          <AlertDialogContent
            aria-labelledby="delete-video-title"
            aria-describedby="delete-video-description"
          >
            <AlertDialogHeader>
              <AlertDialogTitle id="delete-video-title">Delete Video?</AlertDialogTitle>
              <AlertDialogDescription id="delete-video-description">
                Delete {video.title} ({video.youtube_id}) from archive. This cannot be undone.
                Delete and ignore also prevents future downloads.
              </AlertDialogDescription>
            </AlertDialogHeader>
            {deleted && (
              <p role="status">
                Video deleted. Retry Delete and ignore to finish ignoring, or choose Delete to
                leave.
              </p>
            )}
            {error && (
              <p role="alert" className="text-sm text-foreground">
                {error}
              </p>
            )}
            <AlertDialogFooter>
              <AlertDialogCancel variant="secondary" disabled={pending}>
                <X aria-hidden="true" />
                Cancel
              </AlertDialogCancel>
              <AlertDialogAction
                variant="destructive"
                disabled={pending}
                onClick={event => {
                  event.preventDefault();
                  void removeAndMaybeIgnore(false);
                }}
              >
                <Trash2 aria-hidden="true" />
                Delete
              </AlertDialogAction>
              <AlertDialogAction
                variant="destructive"
                disabled={pending}
                onClick={event => {
                  event.preventDefault();
                  void removeAndMaybeIgnore(true);
                }}
              >
                <Trash2 aria-hidden="true" />
                Delete and Ignore
              </AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>
      )}
      {error && (
        <p role="alert" className="basis-full text-sm text-foreground">
          {error}
        </p>
      )}
    </div>
  );
}
