import { create } from 'zustand';
import loadNotifications, {
  type NotificationResponseType,
} from '../../api/loader/loadNotifications';
import { assertTaskNotifications, pollWhileActive, taskTransition } from './download';
import { requestJson } from './settings';
import { validateTaskErrors, type TaskRun } from './taskRuns';

export type Task = NotificationResponseType[number];

// finished/advanced are counters; subscribers add them to fetch keys to reload on change.
export const useTaskStore = create<{
  tasks: Task[];
  /** Open task errors, shared by every account. */
  errors: TaskRun[];
  /** Why the open errors could not be loaded; running tasks still update. */
  errorsError: string;
  youtubeWarning?: Task;
  error: string;
  finished: number;
  advanced: number;
}>(() => ({ tasks: [], errors: [], errorsError: '', error: '', finished: 0, advanced: 0 }));

// A poll that left before a dismissal answers with the error still open; hide it until the server agrees.
const dismissed = new Set<string>();
const withoutDismissed = (errors: TaskRun[]) => errors.filter(run => !dismissed.has(run.task_id));

/** Dismisses an open error for everyone (administrators only). */
export async function dismissTaskError(taskId: string): Promise<void> {
  await requestJson(`/api/task/errors/${encodeURIComponent(taskId)}/dismiss/`, { method: 'POST' });
  dismissed.add(taskId);
  useTaskStore.setState(state => ({ errors: withoutDismissed(state.errors) }));
}

const failureOf = (caught: unknown, fallback: string) =>
  caught instanceof Error ? caught.message : fallback;

/** Polls running tasks and open errors; each answer applies on its own, so one failing never holds the other. */
export function startTaskPolling(): () => void {
  return pollWhileActive(
    () =>
      Promise.all([
        loadNotifications('all')
          .then(response => {
            if (response.status < 200 || response.status >= 300 || response.error)
              throw new Error(response.error?.error ?? `Request failed (${response.status})`);
            return { list: assertTaskNotifications(response.data), failure: '' };
          })
          .catch((caught: unknown) => ({
            list: undefined,
            failure: failureOf(caught, 'Could not load task status'),
          })),
        requestJson<unknown>('/api/task/errors/')
          .then(validateTaskErrors)
          .then(
            list => ({ list, failure: '' }),
            (caught: unknown) => ({
              list: undefined,
              failure: failureOf(caught, 'Could not load task errors'),
            }),
          ),
      ]),
    ([notifications, errors]) => {
      const state = useTaskStore.getState();
      const next: Partial<ReturnType<typeof useTaskStore.getState>> = {
        error: notifications.failure,
        errors: errors.list ? withoutDismissed(errors.list) : state.errors,
        errorsError: errors.failure,
      };
      if (notifications.list) {
        const tasks = notifications.list.filter(item => item.id !== 'youtube-access');
        const { finished, advanced } = taskTransition(state.tasks, tasks);
        Object.assign(next, {
          tasks,
          youtubeWarning: notifications.list.find(item => item.id === 'youtube-access'),
          finished: state.finished + Number(finished),
          advanced: state.advanced + Number(advanced),
        });
      }
      useTaskStore.setState(next);
      return (next.tasks ?? state.tasks).length > 0;
    },
    busy => (busy ? 1000 : 3000),
    caught => useTaskStore.setState({ error: failureOf(caught, 'Could not load task status') }),
  );
}
