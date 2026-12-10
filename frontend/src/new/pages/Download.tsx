import {
  RotateCcw,
  BellRing,
  DownloadIcon,
  ChevronUp,
  ChevronDown,
  RefreshCw,
  ListPlus,
  Eraser,
  Trash2,
  X,
  EyeOff,
} from 'lucide-react';
import { type Confirmation, useConfirm } from '../components/useConfirm';
import { useCallback, useEffect, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import loadDownloadQueue from '../../api/loader/loadDownloadQueue';
import loadDownloadAggs from '../../api/loader/loadDownloadAggs';
import updateDownloadQueue from '../../api/actions/updateDownloadQueue';
import updateDownloadQueueByFilter, {
  type DownloadQueueStatus,
} from '../../api/actions/updateDownloadQueueByFilter';
import updateTaskByName from '../../api/actions/updateTaskByName';
import loadChannelById from '../../api/loader/loadChannelById';
import updateChannelOverwrites from '../../api/actions/updateChannelOverwrite';
import deleteDownloadQueueByFilter from '../../api/actions/deleteDownloadQueueByFilter';
import { useUserConfigStore } from '../../stores/UserConfigStore';
import useCanManageApp from '../../functions/useCanManageApp';
import { Button } from '../ui/button';
import { Input } from '../ui/input';
import { Textarea } from '../ui/textarea';
import { Checkbox } from '../ui/checkbox';
import { NativeSelect } from '../ui/native-select';
import { Card } from '../ui/card';
import { ViewStylesEnum } from '../../configuration/constants/ViewStyle';
import {
  assertDownloadResponse,
  downloadPage,
  downloadQueryKey,
  downloadPreviousPage,
  downloadBulkScope,
} from '../lib/download';
import { nextPage } from '../pagination';
import { DownloadItem } from '../components/DownloadItem';
import { Collection } from '../components/Collection';
import TaskNotifications from '../components/TaskNotifications';
import { useTaskStore } from '../lib/tasks';

import type { DownloadResponseType } from '../lib/download';

function Download() {
  const { confirm, dialog } = useConfirm();
  const admin = useCanManageApp();
  const { userConfig } = useUserConfigStore();
  const [params, setParams] = useSearchParams();
  const [refresh, setRefresh] = useState(0);
  const [result, setResult] = useState<{
    key: string;
    data?: DownloadResponseType;
    error?: string;
  }>();
  const [channels, setChannels] = useState<{ key: string[]; doc_count: number }[]>([]);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [pending, setPending] = useState(false);
  const [search, setSearch] = useState('');
  const [queueText, setQueueText] = useState('');
  const [fast, setFast] = useState(false);
  const [force, setForce] = useState(false);
  const [autostart, setAutostart] = useState(false);
  const [advanced, setAdvanced] = useState(false);
  const [confirmForget, setConfirmForget] = useState(false);
  const [titleRegex, setTitleRegex] = useState('');
  const [regexError, setRegexError] = useState('');
  const [regexStatus, setRegexStatus] = useState('');
  const [regexDirty, setRegexDirty] = useState(false);
  const [regexLoad, setRegexLoad] = useState<{
    channel: string;
    error?: string;
    loaded: boolean;
  }>();
  const [regexRetry, setRegexRetry] = useState(0);
  const tasks = useTaskStore(state => state.tasks);
  const taskAdvanced = useTaskStore(state => state.advanced);
  const activeTask = tasks.find(task => task.youtube_id);
  const channel = params.get('channel');
  const type = params.get('vid-type');
  const errorFilter = params.get('error');
  const page = downloadPage(params.get('page'));
  const apiPage = page === 1 ? 0 : page;
  const queryKey = downloadQueryKey(apiPage, channel, type, errorFilter, search);
  const response = result?.key === queryKey ? result.data : undefined;
  const queueError = result?.key === queryKey ? result.error : undefined;
  const queueReady = !!response;
  const regexReady = !!channel && regexLoad?.channel === channel && regexLoad.loaded;
  const deleteScope = downloadBulkScope(channel, type);
  const patchScope = downloadBulkScope(channel, type, errorFilter);
  const refreshList = useCallback(() => setRefresh(value => value + 1), []);
  const setFilter = (key: string, value: string) => {
    const next = new URLSearchParams(params);
    if (value && value !== 'all') next.set(key, value);
    else next.delete(key);
    if (key === 'page') {
      if (value === '0') next.delete('page');
    } else next.set('page', '1');
    setParams(next);
  };
  useEffect(() => {
    let active = true;
    if (!admin)
      return () => {
        active = false;
      };
    void loadDownloadQueue({
      page: apiPage,
      channelId: channel || null,
      vid_type: type,
      errorFilterFromUrl: errorFilter,
      search,
    })
      .then(raw => {
        const data = assertDownloadResponse(raw);
        if (active) {
          setResult({ key: queryKey, data });
        }
      })
      .catch(caught => {
        if (active)
          setResult({
            key: queryKey,
            error: caught instanceof Error ? caught.message : 'Could not load downloads',
          });
      });
    return () => {
      active = false;
    };
  }, [admin, apiPage, channel, type, errorFilter, search, refresh, taskAdvanced, queryKey]);
  useEffect(() => {
    let active = true;
    if (!admin || !channel) {
      return () => {
        active = false;
      };
    }
    void loadChannelById(channel)
      .then(raw => {
        if (raw.error || raw.status < 200 || raw.status >= 300 || !raw.data)
          throw new Error(raw.error?.error ?? `Request failed (${raw.status})`);
        if (active) {
          setTitleRegex(raw.data.channel_overwrites?.auto_ignore_filter ?? '');
          setRegexLoad({ channel, loaded: true });
          setRegexError('');
          setRegexStatus('');
        }
      })
      .catch(caught => {
        if (active)
          setRegexLoad({
            channel,
            loaded: false,
            error: caught instanceof Error ? caught.message : 'Could not load channel filter',
          });
      });
    return () => {
      active = false;
    };
  }, [admin, channel, regexRetry]);
  useEffect(() => {
    let active = true;
    if (!admin)
      return () => {
        active = false;
      };
    void loadDownloadAggs()
      .then(raw => {
        if (raw.error || raw.status < 200 || raw.status >= 300 || !Array.isArray(raw.data?.buckets))
          throw new Error(raw.error?.error ?? `Request failed (${raw.status})`);
        if (active) setChannels(raw.data.buckets);
      })
      .catch(caught => {
        if (active) setError(caught instanceof Error ? caught.message : 'Could not load channels');
      });
    return () => {
      active = false;
    };
  }, [admin, refresh]);
  const action = async (
    run: () => Promise<unknown>,
    message: string,
    consent?: Confirmation,
  ): Promise<boolean> => {
    if (pending) return false;
    setPending(true);
    setError('');
    setNotice('');
    try {
      if (consent && !(await confirm(consent))) return false;
      const result = (await run()) as { status?: number; error?: { error: string } };
      if (
        result?.error ||
        (result?.status !== undefined && (result.status < 200 || result.status >= 300))
      )
        throw new Error(result.error?.error ?? `Request failed (${result.status})`);
      setNotice(message);
      refreshList();
      return true;
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : 'Request failed');
      return false;
    } finally {
      setPending(false);
    }
  };
  if (!admin)
    return (
      <Card className="p-4">
        <h1 className="text-lg font-semibold">Downloads</h1>
        <p role="alert">Administrator access required.</p>
      </Card>
    );
  const list = response?.data ?? [];
  const pagination = response?.paginate;
  const currentPage = pagination?.current_page ?? apiPage;
  const lastPage = pagination?.last_page || 0;
  const previousPage = downloadPreviousPage(currentPage);
  const followingPage = nextPage(
    pagination
      ? {
          ...pagination,
          last_page: pagination.last_page || undefined,
          next_pages: pagination.next_pages as [] | undefined,
          prev_pages: pagination.prev_pages || undefined,
        }
      : undefined,
  );
  return (
    <section className="space-y-3">
      {dialog}
      <header>
        <title>YouTube Archivar | Downloads</title>
        <h1 className="sr-only">
          Downloads{channel && list[0] ? ` for ${list[0].channel_name}` : ''}
        </h1>
      </header>
      {error && (
        <p role="alert" className="text-sm text-foreground">
          {error}
        </p>
      )}
      {queueError && (
        <p role="alert" className="text-sm text-foreground">
          {queueError}{' '}
          <Button variant="default" onClick={refreshList}>
            <RotateCcw aria-hidden="true" />
            Retry loading queue
          </Button>
        </p>
      )}
      {!queueReady && !queueError && <p role="status">Loading queue…</p>}
      {notice && (
        <p role="status" className="text-sm">
          {notice}
        </p>
      )}
      <TaskNotifications />
      <div className="flex flex-wrap gap-2">
        <Button
          variant="default"
          disabled={pending}
          onClick={() =>
            void action(() => updateTaskByName('update_subscribed'), 'Subscription check started')
          }
        >
          <BellRing aria-hidden="true" />
          Check subscriptions now
        </Button>
        <Button
          variant="default"
          disabled={pending}
          onClick={() =>
            void action(() => updateTaskByName('download_pending'), 'Download started')
          }
        >
          <DownloadIcon aria-hidden="true" />
          Start download
        </Button>
        <Button
          variant="secondary"
          aria-expanded={advanced}
          onClick={() => setAdvanced(value => !value)}
        >
          {advanced ? <ChevronUp aria-hidden="true" /> : <ChevronDown aria-hidden="true" />}
          {advanced ? 'Hide advanced' : 'Show advanced'}
        </Button>
        <Button variant="secondary" onClick={refreshList}>
          <RefreshCw aria-hidden="true" />
          Refresh
        </Button>
      </div>
      <Card className="space-y-2 p-3">
        <h2 className="font-medium">Add to download queue</h2>
        <Textarea
          className="min-h-20"
          aria-label="Video, channel, or playlist URLs"
          value={queueText}
          onChange={event => setQueueText(event.target.value)}
          placeholder="Enter video, channel or playlist IDs or URLs, one per line"
        />
        <div className="flex flex-wrap gap-4 text-sm">
          {[
            ['Fast add', fast, setFast],
            ['Re-download', force, setForce],
            ['Auto download', autostart, setAutostart],
          ].map(([label, value, setter]) => (
            <label key={String(label)} className="flex items-center gap-2">
              <Checkbox
                checked={Boolean(value)}
                onCheckedChange={checked => (setter as (v: boolean) => void)(checked === true)}
              />
              {String(label)}
            </label>
          ))}
        </div>
        <Button
          variant="default"
          disabled={pending || !queueText.trim()}
          onClick={() =>
            void action(
              () =>
                updateDownloadQueue({
                  youtubeIdStrings: queueText.trim(),
                  flat: fast,
                  force,
                  autostart,
                }),
              'Queue updated',
            ).then(success => {
              if (success) setQueueText('');
            })
          }
        >
          <ListPlus aria-hidden="true" />
          Add to queue
        </Button>
      </Card>
      <div className="flex flex-wrap items-center gap-2 text-sm">
        {advanced && (
          <>
            <NativeSelect
              aria-label="Video type"
              value={type ?? 'all'}
              onChange={event => setFilter('vid-type', event.target.value)}
            >
              <option value="all">All types</option>
              <option value="videos">Videos</option>
              <option value="streams">Live streams</option>
              <option value="shorts">Shorts</option>
            </NativeSelect>
            <NativeSelect
              aria-label="Channel"
              value={channel ?? 'all'}
              onChange={event => setFilter('channel', event.target.value)}
            >
              <option value="all">All channels</option>
              {channels.map(item => (
                <option key={item.key[1]} value={item.key[1]}>
                  {item.key[0]} ({item.doc_count})
                </option>
              ))}
            </NativeSelect>
            <NativeSelect
              aria-label="Error state"
              value={errorFilter ?? 'all'}
              onChange={event => setFilter('error', event.target.value)}
            >
              <option value="all">All errors</option>
              <option value="true">Has error</option>
              <option value="false">No error</option>
            </NativeSelect>
            <Input
              aria-label="Search downloads"
              placeholder="Search titles"
              value={search}
              onChange={event => setSearch(event.target.value)}
            />
            {channel && (
              <Card className="w-full space-y-2 p-3">
                <label htmlFor="download-title-regex" className="font-medium">
                  Channel title auto-ignore regex
                </label>
                <p className="text-xs text-muted-foreground">
                  PCRE2 regular expression. Matching titles are ignored before download; existing
                  downloads are unaffected. Leave it blank to turn the filter off.
                </p>
                <Textarea
                  id="download-title-regex"
                  className="min-h-20 font-mono"
                  value={regexReady ? titleRegex : ''}
                  disabled={!regexReady || pending}
                  onChange={event => {
                    setTitleRegex(event.target.value);
                    setRegexDirty(true);
                    setRegexError('');
                    setRegexStatus('');
                  }}
                  // Saves when focus leaves, like every other setting field.
                  onBlur={() => {
                    if (!regexReady || !regexDirty || !channel) return;
                    setRegexDirty(false);
                    setPending(true);
                    setRegexError('');
                    setRegexStatus('');
                    void updateChannelOverwrites(channel, 'auto_ignore_filter', titleRegex || null)
                      .then(result => {
                        if (result.error || result.status < 200 || result.status >= 300)
                          throw new Error(
                            result.error?.error ?? `Request failed (${result.status})`,
                          );
                        setRegexStatus('Saved');
                      })
                      .catch(caught =>
                        setRegexError(
                          caught instanceof Error ? caught.message : 'Could not save filter',
                        ),
                      )
                      .finally(() => setPending(false));
                  }}
                />
                {!regexReady &&
                  (regexLoad?.channel === channel && regexLoad.error ? (
                    <p role="alert">
                      {regexLoad.error}{' '}
                      <Button
                        variant="default"
                        onClick={() => {
                          setRegexLoad(undefined);
                          setRegexRetry(value => value + 1);
                        }}
                      >
                        <RotateCcw aria-hidden="true" />
                        Retry channel filter
                      </Button>
                    </p>
                  ) : (
                    <p role="status">Loading channel filter…</p>
                  ))}
                {regexReady && regexStatus && <span role="status">{regexStatus}</span>}
                {regexReady && regexError && (
                  <p role="alert" className="text-foreground">
                    {regexError}
                  </p>
                )}
              </Card>
            )}
            {search && (
              <Button variant="secondary" onClick={() => setSearch('')}>
                <Eraser aria-hidden="true" />
                Clear search
              </Button>
            )}
            <p className="w-full text-xs text-muted-foreground">
              Bulk updates affect all matches for {patchScope}. Title search is excluded; not
              limited to visible page.
            </p>
            <div className="flex flex-wrap gap-1">
              {(
                [
                  ['ignore', 'Ignore', 'secondary', EyeOff],
                  ['priority', 'Download now', 'default', DownloadIcon],
                  ['clear_error', 'Clear errors', 'secondary', Eraser],
                ] as const
              ).map(([status, label, variant, Icon]) => (
                <Button
                  key={status}
                  variant={variant}
                  disabled={pending || !queueReady}
                  onClick={() =>
                    void action(
                      () =>
                        updateDownloadQueueByFilter(
                          'pending',
                          channel,
                          type,
                          errorFilter,
                          status as DownloadQueueStatus,
                        ),
                      label,
                    )
                  }
                >
                  <Icon aria-hidden="true" />
                  {label}
                </Button>
              ))}
            </div>
            <p className="w-full text-xs text-muted-foreground">
              Forget scope: {deleteScope}. The title search and the error filter are excluded; this
              affects every entry matching the status, channel and type. Clear the title search and
              the error filter before deleting.
            </p>
            {confirmForget ? (
              <>
                <Button
                  variant="destructive"
                  disabled={pending || !queueReady || !!search || !!errorFilter}
                  onClick={() => {
                    const channelId = channel;
                    const videoType = type;
                    const scope = deleteScope;
                    void action(
                      () => deleteDownloadQueueByFilter('pending', channelId, videoType),
                      'Filtered queue forgotten',
                      {
                        title: 'Forget filtered queue?',
                        description: `Forget all queue entries matching ${scope}. Title search and error filters are excluded. This affects every entry matching the status, channel and type, not only the visible page.`,
                        actionLabel: 'Forget',
                        variant: 'destructive',
                        icon: Trash2,
                      },
                    ).then(success => {
                      if (success) setConfirmForget(false);
                    });
                  }}
                >
                  <Trash2 aria-hidden="true" />
                  Confirm forget
                </Button>
                <Button variant="secondary" onClick={() => setConfirmForget(false)}>
                  <X aria-hidden="true" />
                  Cancel
                </Button>
              </>
            ) : (
              <Button
                variant="destructive"
                disabled={pending || !queueReady || !!search || !!errorFilter}
                onClick={() => setConfirmForget(true)}
              >
                <Trash2 aria-hidden="true" />
                Forget filtered
              </Button>
            )}
          </>
        )}
      </div>
      <p className="text-sm text-muted-foreground">
        Total videos in queue: {pagination?.total_hits ?? '—'}
        {channel && ` · channel ${list[0]?.channel_name ?? channel}`}
        {type && ` · ${type}`}
      </p>
      {queueReady && list.length === 0 && !queueError && (
        <p className="py-8 text-center text-sm text-muted-foreground">No downloads found.</p>
      )}
      <Collection grid={userConfig.view_style_downloads === 'grid'}>
        {list.map(item => (
          <DownloadItem
            key={`${item.channel_id}_${item.timestamp}_${item.youtube_id}`}
            download={item}
            task={activeTask?.youtube_id === item.youtube_id ? activeTask : undefined}
            grid={userConfig.view_style_downloads === ViewStylesEnum.Grid}
            refresh={refreshList}
          />
        ))}
      </Collection>
      {pagination && (
        <nav
          aria-label="Download pages"
          className="flex flex-wrap items-center justify-center gap-2"
        >
          {pagination.prev_pages?.map(previousPage => (
            <Button
              key={previousPage}
              variant="outline"
              aria-label={`Go to page ${previousPage}`}
              onClick={() => setFilter('page', String(previousPage))}
            >
              {previousPage}
            </Button>
          ))}
          <Button
            variant="outline"
            disabled={previousPage === undefined}
            onClick={() => previousPage !== undefined && setFilter('page', String(previousPage))}
          >
            Previous
          </Button>
          <span className="text-sm">
            Page {currentPage === 0 ? 1 : currentPage}
            {lastPage > 0 ? ` of ${lastPage}` : ''} · {pagination.total_hits} items
          </span>
          <Button
            variant="outline"
            disabled={followingPage === undefined}
            onClick={() => followingPage !== undefined && setFilter('page', String(followingPage))}
          >
            Next
          </Button>
          {pagination.next_pages?.map(nextPage => (
            <Button
              key={nextPage}
              variant="outline"
              aria-label={`Go to page ${nextPage}`}
              onClick={() => setFilter('page', String(nextPage))}
            >
              {nextPage}
            </Button>
          ))}
          {pagination.last_page !== false && pagination.last_page > 0 && (
            <Button
              variant="outline"
              onClick={() => setFilter('page', String(pagination.last_page))}
            >
              Last ({pagination.last_page})
            </Button>
          )}
        </nav>
      )}
    </section>
  );
}

export default Download;
