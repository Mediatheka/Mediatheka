import test from 'node:test';
import assert from 'node:assert/strict';
import { assertDownloadResponse, assertTaskNotifications } from '../src/new/lib/download.ts';

test('download contract accepts backend empty-queue pagination sentinel', () => {
  assert.deepEqual(
    assertDownloadResponse({
      status: 200,
      data: {
        data: [],
        paginate: {
          current_page: 0,
          last_page: 0,
          max_hits: false,
          next_pages: [],
          page_from: 0,
          page_size: 50,
          params: 'filter=pending',
          prev_pages: null,
          total_hits: 0,
        },
      },
    }).paginate.last_page,
    0,
  );
});

test('notification contract accepts null command emitted by backend', () => {
  const task = {
    api_start: true,
    api_stop: false,
    command: null,
    group: 'download',
    id: 'task-id',
    level: 'info',
    messages: [],
    progress: 0,
    title: 'Task',
  };
  assert.deepEqual(assertTaskNotifications([task]), [task]);
});

test('download contract accepts fields omitted by backend serializer', () => {
  const response = assertDownloadResponse({
    status: 200,
    data: {
      data: [
        {
          youtube_id: 'id',
          title: 'title',
          channel_id: 'c',
          channel_indexed: true,
          channel_name: 'channel',
          duration: '1:00',
          published: null,
          timestamp: null,
          vid_thumb_url: null,
          vid_type: 'videos',
        },
      ],
      paginate: {
        page_size: 12,
        page_from: 0,
        current_page: 0,
        last_page: false,
        next_pages: [],
        prev_pages: null,
        total_hits: 1,
        max_hits: false,
        params: '',
      },
    },
  });
  assert.equal(response.data[0].youtube_id, 'id');
});

test('ignored summary contract requires every reason count', async () => {
  const { assertIgnoredSummary, IGNORE_GROUPS } = await import('../src/new/lib/download.ts');
  const summary = {
    total: 3,
    reasons: {
      rolling_window: 1,
      members_only: 0,
      title_filter: 1,
      global_title_filter: 0,
      none: 1,
    },
  };
  assert.deepEqual(assertIgnoredSummary({ status: 200, data: summary }), summary);
  assert.deepEqual(
    IGNORE_GROUPS.map(group => group.reason),
    ['none', 'global_title_filter', 'title_filter', 'rolling_window', 'members_only'],
  );
  assert.deepEqual(
    IGNORE_GROUPS.map(group => group.label),
    ['By Hand', 'Global Filter', 'Channel Filter', 'Rolling Window', 'Members-Only'],
  );
  assert.equal(
    IGNORE_GROUPS.find(group => group.reason === 'global_title_filter').help,
    'Their titles match the global title filter, so they are not downloaded.',
  );
  assert.throws(
    () =>
      assertIgnoredSummary({
        status: 200,
        data: { ...summary, reasons: { ...summary.reasons, global_title_filter: undefined } },
      }),
    /Invalid ignored videos response/,
  );
  assert.throws(
    () => assertIgnoredSummary({ status: 403, error: { error: 'Forbidden' } }),
    /Forbidden/,
  );
});

test('ignored downloads name the reason, rows without one are user ignores', async () => {
  const { downloadStatusLabel } = await import('../src/new/lib/download.ts');
  assert.equal(downloadStatusLabel({ status: 'pending' }), 'Pending');
  assert.equal(downloadStatusLabel({ status: 'ignore' }), 'Ignored');
  assert.equal(
    downloadStatusLabel({ status: 'ignore', ignore_reason: 'rolling_window' }),
    'Ignored by rolling window',
  );
  assert.equal(
    downloadStatusLabel({ status: 'ignore', ignore_reason: 'title_filter' }),
    'Ignored by channel filter',
  );
  assert.equal(
    downloadStatusLabel({ status: 'ignore', ignore_reason: 'global_title_filter' }),
    'Ignored by global filter',
  );
  const item = {
    youtube_id: 'v',
    title: 't',
    channel_id: 'c',
    channel_name: 'n',
    status: 'ignore',
    vid_type: 'videos',
    duration: '1:00',
    published: null,
  };
  const page = {
    current_page: 0,
    last_page: 0,
    max_hits: false,
    next_pages: [],
    page_from: 0,
    page_size: 50,
    params: 'filter=ignore',
    prev_pages: null,
    total_hits: 1,
  };
  const response = reason => ({
    status: 200,
    data: { data: [{ ...item, ignore_reason: reason }], paginate: page },
  });
  assert.equal(
    assertDownloadResponse(response('rolling_window')).data[0].ignore_reason,
    'rolling_window',
  );
  assert.equal(
    downloadStatusLabel(assertDownloadResponse(response('members_only')).data[0]),
    'Members-only',
  );
  assert.throws(() => assertDownloadResponse(response('mystery')), /Invalid download queue item/);
});
