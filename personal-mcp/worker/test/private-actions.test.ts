import { expect, it } from 'vitest';
import { ActionNoticeStore, registerActionNoticeTools } from '../src/private-actions.ts';
import { createTestWorkStorage, createToolCaller, uuid } from './harness.ts';

it('syncs private-app action notices, reads them via MCP, and queues idempotent owner confirmations', async () => {
  const store = new ActionNoticeStore(createTestWorkStorage());
  const call = createToolCaller('action-notice-test', (server) => {
    registerActionNoticeTools(server, store);
  });

  const initial = await call('action_notice_get', {});
  expect(initial.result?.structuredContent).toEqual({ due: false, notices: [], confirmations: [] });

  const synced = store.sync(
    'private-app',
    {
      notice: {
        notice_id: 'cycle-snap1-run1',
        due: true,
        status_label: '周期已到期，建议执行',
        title: '周期操作提醒：2 项建议',
        summary: '请在完成操作后回复确认以启动下一轮 21 天倒计时。',
        items: [
          { title: '卖出 SYNA 10 股（约 $1,000.00）', detail: '参考价 $100.00' },
          { title: '买入 SYNB 20 股（约 $1,000.00）', detail: '参考价 $50.00' },
        ],
        due_at: '2026-12-22T18:00:00Z',
        countdown_days: 0,
        updated_at: '2026-12-06T20:00:00Z',
      },
    },
    '2026-12-06T20:00:00Z',
  );
  expect(synced.pending_confirmations).toEqual([]);

  const read = await call('action_notice_get', {});
  const body = read.result?.structuredContent as {
    due: boolean;
    notices: Array<{ notice_id: string; items: Array<{ title: string }> }>;
  };
  expect(body.due).toBe(true);
  expect(body.notices).toHaveLength(1);
  expect(body.notices[0]?.notice_id).toBe('cycle-snap1-run1');
  expect(body.notices[0]?.items).toHaveLength(2);

  // Stale notice_id is refused.
  const stale = await call('action_notice_confirm', {
    request_id: uuid(1),
    notice_id: 'cycle-old',
  });
  expect(stale.result?.isError || stale.error !== undefined).toBe(true);

  // Valid owner confirmation with mid-stream cash flow.
  const confirmed = await call('action_notice_confirm', {
    request_id: uuid(2),
    notice_id: 'cycle-snap1-run1',
    cash_flow_usd: '+7000',
    note: '已按建议完成操作',
  });
  expect(confirmed.result?.structuredContent).toMatchObject({
    replayed: false,
    confirmation: {
      request_id: uuid(2),
      notice_id: 'cycle-snap1-run1',
      state: 'pending',
      cash_flow_usd: '+7000',
      fills_count: 0,
    },
  });

  // Same request_id + same input replays cleanly; different input conflicts.
  const replayed = await call('action_notice_confirm', {
    request_id: uuid(2),
    notice_id: 'cycle-snap1-run1',
    cash_flow_usd: '+7000',
    note: '已按建议完成操作',
  });
  expect(replayed.result?.structuredContent).toMatchObject({ replayed: true });
  const conflict = await call('action_notice_confirm', {
    request_id: uuid(2),
    notice_id: 'cycle-snap1-run1',
    cash_flow_usd: '+8000',
  });
  expect(conflict.result?.isError || conflict.error !== undefined).toBe(true);

  // Once a confirmation is pending for the current notice_id, scheduled read sees due: false so it stays quiet.
  const afterQueue = await call('action_notice_get', {});
  expect((afterQueue.result?.structuredContent as { due: boolean }).due).toBe(false);

  // Source app drains pending confirmation and reports it applied with refreshed 21-day countdown.
  const drained = store.sync('private-app', {}, '2026-12-06T20:05:00Z');
  expect(drained.pending_confirmations).toHaveLength(1);
  expect(drained.pending_confirmations[0]).toMatchObject({
    request_id: uuid(2),
    notice_id: 'cycle-snap1-run1',
    cash_flow_usd: '+7000',
  });

  const finished = store.sync(
    'private-app',
    {
      notice: {
        notice_id: 'status-snap2-run1',
        due: false,
        status_label: '倒计时 21 天',
        title: '倒计时 21 天',
        summary: '已确认并启动新一轮 21 天倒计时。',
        items: [],
        due_at: '2026-12-27T20:05:00Z',
        countdown_days: 21,
        updated_at: '2026-12-06T20:05:00Z',
      },
      applied_confirmations: [
        {
          request_id: uuid(2),
          state: 'applied',
          result_summary: '已记录新持仓并开启 21 天倒计时',
        },
      ],
    },
    '2026-12-06T20:05:00Z',
  );
  expect(finished.pending_confirmations).toEqual([]);

  const finalRead = await call('action_notice_get', {});
  expect(finalRead.result?.structuredContent).toMatchObject({
    due: false,
    notices: [{ notice_id: 'status-snap2-run1', countdown_days: 21 }],
    confirmations: [{ request_id: uuid(2), state: 'applied' }],
  });
});

it('keeps one weekly cycle per private app as codes only, beside the notices', async () => {
  const store = new ActionNoticeStore(createTestWorkStorage());
  const call = createToolCaller('weekly-cycle-test', (server) => {
    registerActionNoticeTools(server, store);
  });
  const cycle = {
    cycle: '2026-W50',
    state: 'quality_blocked',
    pipeline_state: null,
    reason: 'QUALITY_REPORT_STALE',
    late: true,
    blocker_groups: 2,
    updated_at: '2026-12-08T15:00:00Z',
  };

  store.sync('private-app', { weekly_cycle: cycle }, '2026-12-08T15:00:00Z');
  expect((await call('action_notice_get', {})).result?.structuredContent).toEqual({
    due: false,
    notices: [],
    weekly_cycles: [{ source: 'private-app', ...cycle }],
    confirmations: [],
  });

  // A later sync replaces the row; a sync without weekly_cycle leaves it as it is.
  store.sync('private-app', {
    weekly_cycle: {
      ...cycle,
      state: 'frozen',
      pipeline_state: 'training',
      reason: null,
      late: false,
      blocker_groups: 0,
    },
  });
  store.sync('private-app', {});
  expect(store.readNotices({ source: 'private-app' })).toMatchObject({
    weekly_cycles: [
      {
        source: 'private-app',
        cycle: '2026-W50',
        state: 'frozen',
        pipeline_state: 'training',
        reason: null,
        late: false,
        blocker_groups: 0,
      },
    ],
  });

  // Free text never gets in: state and reason are codes, and unknown fields are refused.
  for (const bad of [
    { ...cycle, reason: 'Quality gate blocked by 2 groups' },
    { ...cycle, state: 'frozen!' },
    { ...cycle, blocker_groups: -1 },
    { ...cycle, note: 'synthetic' },
  ]) {
    expect(() => store.sync('private-app', { weekly_cycle: bad })).toThrow('invalid_input');
  }
});

it('syncs periodic weekly reports and queues defer actions alongside confirmations', async () => {
  const store = new ActionNoticeStore(createTestWorkStorage());
  const call = createToolCaller('weekly-report-test', (server) => {
    registerActionNoticeTools(server, store);
  });

  const report = {
    report_id: 'report-2026-W51-v1',
    cycle: '2026-W51',
    title: 'Synthetic cycle summary (2026-W51)',
    summary: 'Synthetic status summary with zero private details.',
    alerts: ['Synthetic companion alert'],
    published_at: '2026-12-19T22:00:00Z',
    updated_at: '2026-12-19T22:05:00Z',
  };
  store.sync(
    'private-app',
    {
      notice: {
        notice_id: 'cycle-snap9-run9',
        due: true,
        status_label: '周期已到期',
        title: '周期操作提醒',
        summary: 'Synthetic summary',
        items: [],
        due_at: '2026-12-20T00:00:00Z',
        countdown_days: 0,
        updated_at: '2026-12-19T22:05:00Z',
      },
      weekly_report: report,
    },
    '2026-12-19T22:05:00Z',
  );

  const read = (await call('action_notice_get', {})).result?.structuredContent as Record<string, unknown>;
  expect(read['weekly_reports']).toEqual([{ source: 'private-app', ...report }]);

  // Owner defers the current cycle for one week.
  const deferred = await call('action_notice_confirm', {
    request_id: uuid(9),
    notice_id: 'cycle-snap9-run9',
    action: 'defer',
    note: 'Skip this week',
  });
  expect(deferred.result?.structuredContent).toMatchObject({
    replayed: false,
    confirmation: {
      request_id: uuid(9),
      notice_id: 'cycle-snap9-run9',
      action: 'defer',
      state: 'pending',
      note: 'Skip this week',
    },
  });

  const drained = store.sync('private-app', {}, '2026-12-19T22:10:00Z');
  expect(drained.pending_confirmations).toHaveLength(1);
  expect(drained.pending_confirmations[0]).toMatchObject({
    request_id: uuid(9),
    source: 'private-app',
    notice_id: 'cycle-snap9-run9',
    action: 'defer',
    note: 'Skip this week',
  });
});

it('refuses, before queueing, the amounts a deferral or an empty fills list would lose', async () => {
  const store = new ActionNoticeStore(createTestWorkStorage());
  const call = createToolCaller('confirm-amounts-test', (server) => {
    registerActionNoticeTools(server, store);
  });
  const notice = {
    notice_id: 'cycle-snap4-run4',
    due: true,
    status_label: '周期已到期',
    title: '周期操作提醒',
    summary: 'Synthetic summary',
    items: [],
    due_at: '2026-12-20T00:00:00Z',
    countdown_days: 0,
    updated_at: '2026-12-19T22:05:00Z',
  };
  store.sync('private-app', { notice }, '2026-12-19T22:05:00Z');
  const fill = { symbol: 'SYNA', side: 'buy', shares: '1', price_usd: '10' };
  const confirm = (input: Record<string, unknown>) =>
    call('action_notice_confirm', { request_id: uuid(30), notice_id: notice.notice_id, ...input });
  for (const [input, says] of [
    [{ action: 'defer', cash_flow_usd: '+500' }, 'not recorded'],
    [{ action: 'defer', fills: [fill] }, 'not recorded'],
    [{ action: 'defer', cash_usd: '100' }, 'not recorded'],
    [{ cash_flow_usd: '+500', fills: [] }, 'empty fills list'],
  ] as const) {
    const refused = await confirm(input);
    expect(refused.error !== undefined || refused.result?.isError === true, JSON.stringify(input)).toBe(true);
    expect(JSON.stringify(refused)).toContain(says);
  }
  expect(store.sync('private-app', {}, '2026-12-19T22:06:00Z').pending_confirmations).toEqual([]);
  // The same amounts go with a confirmation, and the refused calls did not use the request ID.
  expect((await confirm({ cash_flow_usd: '+500', fills: [fill] })).result?.structuredContent).toMatchObject({
    replayed: false,
    confirmation: { state: 'pending', cash_flow_usd: '+500', fills_count: 1 },
  });
});
