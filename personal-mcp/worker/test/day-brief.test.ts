import type { ReadHomeResponse } from '@ziyixi/proto/dashboard/mcp/v1/home_service_wire';
import { expect, it } from 'vitest';
import { DAY_BRIEF_INSTRUCTIONS, registerDayBrief, type DayBriefStores } from '../src/day-brief.ts';
import type { ContentToolEnv } from '../src/content.ts';
import type { GraphReviewService } from '@ziyixi/proto/graph/review/v1/graph_review_service_wire';
import { RunReportStore } from '../src/run-reports.ts';
import { AgentInboxStore } from '../src/agent-inbox.ts';
import { createTestWorkStorage, createToolCaller } from './harness.ts';
import { createTestRecords } from './records.ts';

const NOW = new Date('2026-10-21T15:30:00Z');
const DAY = '2026-10-21';

interface Seen {
  source: 'mail' | 'tasks';
  path: string;
  query: Record<string, string>;
}
type Backend = (path: string, query: URLSearchParams) => Response;

function task(id: string, title: string, dueDate: string) {
  return { name: `tasks/${id}`, id, title, priority: 2, due_date: dueDate };
}

const TASKS: Backend = (path, query) => {
  if (path === '/api/tasks/v1/focusDays')
    return Response.json({
      today: DAY,
      days: [
        { day: '2026-10-20', task_ids: ['old'] },
        { day: DAY, task_ids: ['step-1', 'step-2'], done_task_ids: ['step-0'] },
      ],
      tasks: [
        { task_id: 'step-1', title: 'Synthetic step', parent_title: 'Synthetic project', duration_minutes: 30 },
        { task_id: 'step-2', title: 'Synthetic second step' },
      ],
    });
  if (path === '/api/tasks/v1/plan')
    return Response.json({
      name: 'plan',
      today: DAY,
      week_start: '2026-10-19',
      weekly_bets: [
        { name: 'weeklyBets/2026-10-19-work', week_start: '2026-10-19', area: 'work', text: 'Synthetic goal' },
      ],
    });
  if (path === '/api/tasks/v1/catalog')
    return Response.json({
      name: 'catalog',
      task_counts: [
        { view: 'inbox', count: 7 },
        { view: 'today', count: 3 },
        { view: 'project', id: 'p', count: 9 },
      ],
    });
  if (query.get('query') === 'today') return Response.json({ tasks: [task('due', 'Synthetic due task', DAY)] });
  return Response.json({ tasks: [task('late', 'Synthetic late task', '2026-10-19')], next_page_token: 'more' });
};

const MAIL: Backend = (path) =>
  path.endsWith('/mailInbox')
    ? Response.json({ name: 'mailInbox', pending_count: 12, carryover_count: 4, needs_action_count: 2 })
    : Response.json({
        mail_items: [
          {
            name: 'mailItems/new',
            id: 'new',
            title: 'Synthetic form',
            brief: 'Synthetic form due Friday.',
            etag: 'e1',
            receive_time: '2026-10-21T14:00:00Z',
            needs_action: true,
            pending: true,
          },
          {
            name: 'mailItems/old',
            id: 'old',
            title: 'Synthetic card',
            brief: 'Synthetic card to activate.',
            etag: 'e2',
            receive_time: '2026-10-19T14:00:00Z',
            needs_action: true,
            pending: true,
          },
        ],
      });

function home(): ReadHomeResponse {
  const AT = '2026-10-21T15:00:00Z';
  const item = (severity: 'warning' | 'critical') =>
    ({
      source: 'recall',
      code: 'archive_not_connected',
      severity,
      since: AT,
      metrics: {},
      target: { view: 'ops', entry: 'recall' },
    }) as const;
  return {
    generated_at: AT,
    build: 'synthetic',
    rev: 3,
    refresh: {
      last_tick_at: AT,
      next_tick_at: '2026-10-21T15:30:00Z',
      last_refresh_at: null,
      next_refresh_at: AT,
      refreshed: false,
    },
    entries: [
      {
        id: 'recall',
        level: 'warning',
        reason: 'archive_not_connected',
        checked_at: AT,
        consecutive_failures: 0,
        top_signals: [],
        metric: null,
      },
      {
        id: 'watch',
        level: 'ok',
        reason: null,
        checked_at: AT,
        consecutive_failures: 0,
        top_signals: [],
        metric: { kind: 'counter', name: 'changes_new', value: 3 },
      },
    ],
    attention: [
      { occurrence_seq: 7, item: item('warning') },
      { occurrence_seq: 8, item: item('critical') },
    ],
    head_seq: 8,
    control_unavailable_count: 0,
  };
}

function setup(
  sources: {
    mail?: Backend;
    tasks?: Backend;
    due?: boolean;
    homeDown?: boolean;
    now?: Date;
    weeklyCycles?: unknown[];
    weeklyReports?: unknown[];
    edition?: { issue_date: string; title: string; items: unknown[] } | 'broken';
    reminded?: { issue_date: string; keys: string[] };
    reviewPacks?: unknown;
    reports?: RunReportStore | 'broken';
    inbox?: AgentInboxStore | 'broken';
    records?: DayBriefStores['records'];
  } = {},
) {
  const seen: Seen[] = [];
  const binding = (source: 'mail' | 'tasks', backend: Backend) =>
    ({
      fetch(request: Request) {
        const url = new URL(request.url);
        seen.push({ source, path: url.pathname, query: Object.fromEntries(url.searchParams) });
        return Promise.resolve(backend(url.pathname, url.searchParams));
      },
    }) as unknown as Fetcher;
  const reviewCalls: unknown[] = [];
  const review =
    sources.reviewPacks === undefined
      ? {}
      : {
          GRAPH_REVIEW: {
            listReviewPacks: (request: unknown) => {
              reviewCalls.push(request);
              return sources.reviewPacks instanceof Error
                ? Promise.reject(sources.reviewPacks)
                : Promise.resolve(sources.reviewPacks);
            },
          } as unknown as GraphReviewService,
        };
  const env: ContentToolEnv & { GRAPH_REVIEW?: GraphReviewService } = {
    ...review,
    TODOFY_MAIL: binding('mail', sources.mail ?? MAIL),
    TASKS: binding('tasks', sources.tasks ?? TASKS),
    RECALL: binding('mail', () => new Response(null, { status: 500 })),
    HOME: {
      readHome: () => (sources.homeDown ? Promise.reject(new Error('Synthetic outage')) : Promise.resolve(home())),
      readUsage: () => Promise.reject(new Error('unused')),
      readAppStatus: () => Promise.reject(new Error('unused')),
    },
  };
  const notices = {
    readNotices: () => ({
      due: sources.due ?? false,
      notices: sources.due
        ? [
            {
              source: 'private-app',
              notice_id: 'n1',
              due: true,
              status_label: 'Synthetic due',
              title: 'Synthetic cycle',
              summary: 'Synthetic summary text',
              items: [{ title: 'Synthetic item', detail: '' }],
              due_at: null,
              countdown_days: 0,
              updated_at: '2026-10-21T00:00:00Z',
            },
          ]
        : [],
      ...(sources.weeklyCycles ? { weekly_cycles: sources.weeklyCycles } : {}),
      ...(sources.weeklyReports ? { weekly_reports: sources.weeklyReports } : {}),
    }),
  };
  const newsletter =
    sources.edition === undefined
      ? undefined
      : ({
          today: () => {
            if (sources.edition === 'broken') throw new Error('Synthetic store failure');
            return { edition: sources.edition, feedback: [] };
          },
          reminded: () => {
            if (sources.edition === 'broken') throw new Error('Synthetic store failure');
            return sources.reminded ?? null;
          },
        } as unknown as DayBriefStores['newsletter']);
  const reports =
    sources.reports === 'broken'
      ? {
          since: () => {
            throw new Error('Synthetic store failure');
          },
        }
      : sources.reports;
  const inbox =
    sources.inbox === 'broken'
      ? {
          briefSummary: () => {
            throw new Error('Synthetic store failure');
          },
        }
      : sources.inbox;
  const call = createToolCaller('day-brief', (server) => {
    registerDayBrief(server, env, notices, () => sources.now ?? NOW, {
      newsletter,
      reports,
      inbox,
      records: sources.records,
    });
  });
  return { seen, call, reviewCalls };
}

it('reads the whole day in one call with short fields and a report for the morning', async () => {
  const { seen, call } = setup({ due: true });
  const answer = (await call('day_brief', {})).result?.structuredContent as Record<string, unknown>;
  expect(answer).toEqual({
    generated_at: NOW.toISOString(),
    mode: 'full',
    since: '2026-10-20T15:30:00.000Z',
    speak: { level: 'report', reasons: ['action_notice_due', 'new_mail_needs_action', 'tasks_overdue'] },
    instructions: DAY_BRIEF_INSTRUCTIONS,
    tasks: {
      today: DAY,
      today_count: 3,
      inbox_count: 7,
      due_today: [
        { id: 'due', title: 'Synthetic due task', priority: 2, due_date: DAY, deadline: '', must_start: false },
      ],
      due_today_more: false,
      overdue: [
        {
          id: 'late',
          title: 'Synthetic late task',
          priority: 2,
          due_date: '2026-10-19',
          deadline: '',
          must_start: false,
        },
      ],
      overdue_more: true,
      focus_queue: [
        { id: 'step-1', title: 'Synthetic step', parent_title: 'Synthetic project', duration_minutes: 30 },
        { id: 'step-2', title: 'Synthetic second step', parent_title: '', duration_minutes: 0 },
      ],
      focus_done_count: 1,
    },
    mail: {
      pending_count: 12,
      needs_action_count: 2,
      no_action_count: 10,
      new_needs_action_count: 1,
      needs_action: [
        {
          id: 'new',
          etag: 'e1',
          title: 'Synthetic form',
          brief: 'Synthetic form due Friday.',
          receive_time: '2026-10-21T14:00:00.000Z',
        },
        {
          id: 'old',
          etag: 'e2',
          title: 'Synthetic card',
          brief: 'Synthetic card to activate.',
          receive_time: '2026-10-19T14:00:00.000Z',
        },
      ],
    },
    home: { generated_at: '2026-10-21T15:00:00Z', attention_count: 2, critical_count: 1, watch_changes_new: 3 },
    action_notices: {
      due: true,
      notices: [
        {
          source: 'private-app',
          notice_id: 'n1',
          due: true,
          status_label: 'Synthetic due',
          title: 'Synthetic cycle',
          due_at: null,
          countdown_days: 0,
          item_count: 1,
        },
      ],
    },
    unavailable: [],
  });
  expect(JSON.stringify(answer)).not.toContain('Synthetic summary text');
  expect(seen.map((request) => [request.source, request.path, request.query])).toEqual(
    expect.arrayContaining([
      ['tasks', '/api/tasks/v1/focusDays', { start_day: '', end_day: '' }],
      ['tasks', '/api/tasks/v1/catalog', { include_task_counts: 'true' }],
      ['tasks', '/api/tasks/v1/tasks', { view: 'filter', query: 'today', page_size: '10' }],
      ['tasks', '/api/tasks/v1/tasks', { view: 'filter', query: 'overdue', order_by: 'due_date', page_size: '10' }],
      ['mail', '/api/mail/v1/mailInbox', {}],
      ['mail', '/api/mail/v1/mailItems', { page_size: '5', needs_action_only: 'true' }],
      ['tasks', '/api/tasks/v1/plan', {}],
    ]),
  );
  expect(seen).toHaveLength(7);
  expect(answer).not.toHaveProperty('week');
});

it("adds the new week's Bets on a Sunday morning, and never writes", async () => {
  const SUNDAY = '2026-10-25';
  const tasks: Backend = (path, query) =>
    path === '/api/tasks/v1/plan'
      ? Response.json({
          name: 'plan',
          today: SUNDAY,
          week_start: '2026-10-26',
          weekly_bets: [
            {
              name: 'weeklyBets/2026-10-19-personal',
              week_start: '2026-10-19',
              area: 'personal',
              text: 'Synthetic old goal',
            },
            {
              name: 'weeklyBets/2026-10-26-personal',
              week_start: '2026-10-26',
              area: 'personal',
              text: 'Synthetic new goal',
            },
            { name: 'weeklyBets/2026-10-26-work', week_start: '2026-10-26', area: 'work', text: ' ' },
          ],
        })
      : TASKS(path, query);
  const { seen, call } = setup({ tasks, now: new Date('2026-10-25T15:30:00Z') });
  const answer = (await call('day_brief', {})).result?.structuredContent as Record<string, unknown>;
  expect(answer['week']).toEqual({ week_start: '2026-10-26', bets_set: ['personal'] });
  expect(JSON.stringify(answer)).not.toContain('Synthetic new goal');
  expect(seen.every((request) => !request.path.includes('weeklyBets'))).toBe(true);
  const light = setup({ tasks, now: new Date('2026-10-25T20:00:00Z') });
  expect((await light.call('day_brief', { mode: 'light' })).result?.structuredContent).not.toHaveProperty('week');
  expect(light.seen.some((request) => request.path === '/api/tasks/v1/plan')).toBe(false);
});

it('stays silent on a light check when nothing new needs the owner, and speaks for new mail', async () => {
  const quiet = setup({
    mail: (path, query) =>
      path.endsWith('/mailInbox')
        ? MAIL(path, query)
        : Response.json({
            mail_items: [
              {
                name: 'mailItems/old',
                id: 'old',
                title: 'Synthetic card',
                etag: 'e2',
                receive_time: '2026-10-21T09:00:00Z',
                needs_action: true,
                pending: true,
              },
            ],
          }),
  });
  const silent = (await quiet.call('day_brief', { mode: 'light' })).result?.structuredContent as {
    speak: unknown;
    since: string;
  };
  expect([silent.speak, silent.since]).toEqual([{ level: 'none', reasons: [] }, '2026-10-21T09:30:00.000Z']);
  const loud = (await setup().call('day_brief', { mode: 'light' })).result?.structuredContent as { speak: unknown };
  expect(loud.speak).toEqual({ level: 'light', reasons: ['new_mail_needs_action'] });
  const since = (await setup().call('day_brief', { mode: 'light', since: '2026-10-21T14:30:00Z' })).result
    ?.structuredContent;
  expect(since).toMatchObject({ speak: { level: 'none', reasons: [] }, mail: { new_needs_action_count: 0 } });
});

it('reads a since with an offset as the moment it names, for new mail and for weekly reports', async () => {
  const report = {
    source: 'private-app',
    report_id: 'rep-2026-W43',
    cycle: '2026-W43',
    title: 'Synthetic weekly summary',
    summary: 'All healthy, no action needed.',
    alerts: [],
    published_at: '2026-10-21T14:00:00Z',
    updated_at: '2026-10-21T14:00:00Z',
  };
  const read = async (since: string) => {
    const brief = (await setup({ weeklyReports: [report] }).call('day_brief', { since })).result
      ?.structuredContent as Record<string, Record<string, unknown>>;
    const relayed = (brief['action_notices']?.['weekly_reports'] as unknown[] | undefined)?.length ?? 0;
    return [brief['since'], brief['mail']?.['new_needs_action_count'], relayed];
  };
  // The new mail came, and the report was published, at 14:00Z.
  const before = ['2026-10-21T13:30:00.000Z', 1, 1];
  const after = ['2026-10-21T14:30:00.000Z', 0, 0];
  expect(await read('2026-10-21T13:30:00Z')).toEqual(before);
  expect(await read('2026-10-21T21:30:00+08:00')).toEqual(before);
  expect(await read('2026-10-21T14:30:00Z')).toEqual(after);
  expect(await read('2026-10-21T06:30:00-08:00')).toEqual(after);
  // A report of the very moment is still relayed, whatever the spelling of its second.
  expect(await read('2026-10-21T14:00:00Z')).toEqual(['2026-10-21T14:00:00.000Z', 1, 1]);
});

it('names a failed source and still answers the others', async () => {
  const { call } = setup({ mail: () => new Response(null, { status: 503 }), homeDown: true });
  const result = (await call('day_brief', { mode: 'light' })).result;
  expect(result?.isError).toBeUndefined();
  const answer = result?.structuredContent as Record<string, unknown>;
  expect(answer['unavailable']).toEqual(['mail', 'home']);
  expect(answer).not.toHaveProperty('mail');
  expect(answer).not.toHaveProperty('home');
  expect(answer).toHaveProperty('tasks');
  expect((await call('day_brief', { mode: 'loud' })).result?.isError).toBe(true);
});

it("passes a private app's weekly cycle codes through beside the notices only while the week is stuck", async () => {
  const cycle = {
    source: 'private-app',
    cycle: '2026-W50',
    state: 'quality_blocked',
    pipeline_state: null,
    reason: 'QUALITY_REPORT_STALE',
    late: true,
    blocker_groups: 2,
    updated_at: '2026-10-21T14:00:00Z',
  };
  const answer = (await setup({ weeklyCycles: [cycle] }).call('day_brief', {})).result?.structuredContent as Record<
    string,
    unknown
  >;
  expect(answer['action_notices']).toEqual({ due: false, notices: [], weekly_cycles: [cycle] });
  expect((await setup().call('day_brief', {})).result?.structuredContent).toMatchObject({
    action_notices: { due: false, notices: [] },
  });
  expect(
    ((await setup().call('day_brief', {})).result?.structuredContent as { action_notices: object }).action_notices,
  ).not.toHaveProperty('weekly_cycles'); // A week that runs on its own, quality blockers included, stays out of the brief.
  const running = [
    {
      ...cycle,
      state: 'companions_done',
      pipeline_state: 'companions_done',
      reason: null,
      late: false,
      blocker_groups: 1,
    },
  ];
  expect(
    (
      (await setup({ weeklyCycles: running }).call('day_brief', {})).result?.structuredContent as {
        action_notices: object;
      }
    ).action_notices,
  ).toEqual({ due: false, notices: [] });
  const held = { ...cycle, late: false };
  expect(
    (
      (await setup({ weeklyCycles: [...running, held] }).call('day_brief', {})).result?.structuredContent as {
        action_notices: object;
      }
    ).action_notices,
  ).toEqual({ due: false, notices: [], weekly_cycles: [held] });
});

it('names the newest newsletter edition in the morning brief only, and never fails on it', async () => {
  const edition = { issue_date: '2026-10-21', title: 'Synthetic edition title', items: [{}, {}, {}] };
  const full = (await setup({ edition }).call('day_brief', {})).result?.structuredContent as Record<string, unknown>;
  expect(full['newsletter']).toEqual({ issue_date: '2026-10-21', title: 'Synthetic edition title', topic_count: 3 });
  expect((await setup({ edition }).call('day_brief', { mode: 'light' })).result?.structuredContent).not.toHaveProperty(
    'newsletter',
  );
  const broken = (await setup({ edition: 'broken' }).call('day_brief', {})).result;
  expect(broken?.isError).toBeUndefined();
  expect(broken?.structuredContent).not.toHaveProperty('newsletter');
});

it("marks what today's newsletter already reminded the owner of", async () => {
  const edition = { issue_date: DAY, title: 'Synthetic edition title', items: [{}] };
  const keys = ['todo.tasks.due', 'todo.tasks.late', 'account.todofy.new'];
  const read = async (issue_date: string) =>
    (await setup({ edition, reminded: { issue_date, keys } }).call('day_brief', {})).result?.structuredContent as {
      tasks: { due_today: object[]; overdue: object[] };
      mail: { needs_action: object[] };
    };
  const today = await read(DAY);
  expect(today.tasks.due_today).toEqual([expect.objectContaining({ id: 'due', in_newsletter: true })]);
  expect(today.tasks.overdue[0]).not.toHaveProperty('in_newsletter');
  expect(today.mail.needs_action.map((item) => 'in_newsletter' in item)).toEqual([true, false]);
  // Yesterday's edition says nothing about today.
  const yesterday = await read('2026-10-20');
  expect(JSON.stringify([yesterday.tasks, yesterday.mail])).not.toContain('in_newsletter');
});

it("relays the link graph review's newest report left since the last morning, in the morning brief only", async () => {
  const pack = (day: string, reported_time?: string) => ({
    day,
    built_time: `${day}T12:50:00Z`,
    total_items: 80,
    judged_items: 80,
    ...(reported_time
      ? { report: { summary: `Synthetic report for ${day}.`, reviewer: 'claude-opus-5-5', reported_time } }
      : {}),
  });
  const reviewPacks = {
    packs: [pack('2026-10-21'), pack('2026-10-20', '2026-10-21T13:00:00Z'), pack('2026-10-19', '2026-10-19T13:00:00Z')],
  };
  const morning = setup({ reviewPacks });
  const full = (await morning.call('day_brief', {})).result?.structuredContent as Record<string, unknown>;
  expect(full['graph_review']).toEqual({
    day: '2026-10-20',
    summary: 'Synthetic report for 2026-10-20.',
    reported_time: '2026-10-21T13:00:00Z',
  });
  expect(morning.reviewCalls).toEqual([{}]);
  expect(DAY_BRIEF_INSTRUCTIONS).toContain('graph_review');
  // An older report is not news; a light read never asks; a review that cannot be read is named and nothing else fails.
  const stale = (
    await setup({ reviewPacks: { packs: [pack('2026-10-19', '2026-10-19T13:00:00Z')] } }).call('day_brief', {})
  ).result?.structuredContent;
  expect(stale).not.toHaveProperty('graph_review');
  const light = setup({ reviewPacks });
  expect((await light.call('day_brief', { mode: 'light' })).result?.structuredContent).not.toHaveProperty(
    'graph_review',
  );
  expect(light.reviewCalls).toEqual([]);
  const down = (await setup({ reviewPacks: new Error('Synthetic outage') }).call('day_brief', {})).result
    ?.structuredContent as Record<string, unknown>;
  expect(down).not.toHaveProperty('graph_review');
  expect(down['unavailable']).toEqual(['graph_review']);
});

it("relays the scheduled runs' reports left since the last morning, in the morning brief only", async () => {
  const reports = new RunReportStore(createTestWorkStorage());
  const left = (day: string, at: string) =>
    reports.report({ run: 'dependency_upgrade', day, summary: `Synthetic report for ${day}.` }, new Date(at));
  left('2026-10-19', '2026-10-19T22:00:00Z');
  left('2026-10-20', '2026-10-20T22:00:00Z');
  left('2026-10-21', '2026-10-21T15:00:00Z');
  const full = (await setup({ reports }).call('day_brief', {})).result?.structuredContent as Record<string, unknown>;
  // The default window is the last 24 hours, newest first; the report of the 19th is not news.
  expect(full['run_reports']).toEqual([
    {
      run: 'dependency_upgrade',
      day: '2026-10-21',
      summary: 'Synthetic report for 2026-10-21.',
      reported_at: '2026-10-21T15:00:00.000Z',
    },
    {
      run: 'dependency_upgrade',
      day: '2026-10-20',
      summary: 'Synthetic report for 2026-10-20.',
      reported_at: '2026-10-20T22:00:00.000Z',
    },
  ]);
  expect(DAY_BRIEF_INSTRUCTIONS).toContain('run_reports');
  // Both reports end with the runs' out-of-scope suggestions, which the brief relays in one sentence.
  expect(DAY_BRIEF_INSTRUCTIONS).toContain('超出范围的建议');
  const later = (await setup({ reports }).call('day_brief', { since: '2026-10-21T00:00:00Z' })).result
    ?.structuredContent as Record<string, unknown>;
  expect((later['run_reports'] as unknown[]).length).toBe(1);
  expect(
    (await setup({ reports }).call('day_brief', { since: '2026-10-21T16:00:00Z' })).result?.structuredContent,
  ).not.toHaveProperty('run_reports');
  expect((await setup({ reports }).call('day_brief', { mode: 'light' })).result?.structuredContent).not.toHaveProperty(
    'run_reports',
  );
  const broken = (await setup({ reports: 'broken' }).call('day_brief', {})).result;
  expect(broken?.isError).toBeUndefined();
  expect(broken?.structuredContent).not.toHaveProperty('run_reports');
});

it('relays fresh weekly_reports in full brief and wakes light brief only on alerts', async () => {
  const quietMail: Backend = (path) =>
    path.endsWith('/mailInbox')
      ? Response.json({ name: 'mailInbox', pending_count: 0, carryover_count: 0, needs_action_count: 0 })
      : Response.json({ mail_items: [] });
  const freshReport = {
    source: 'private-app',
    report_id: 'rep-2026-W51',
    cycle: '2026-W51',
    title: 'Synthetic weekly summary',
    summary: 'All healthy, no action needed.',
    alerts: [],
    published_at: '2026-10-21T10:00:00Z',
    updated_at: '2026-10-21T10:00:00Z',
  };
  const fullFresh = (await setup({ mail: quietMail, weeklyReports: [freshReport] }).call('day_brief', {})).result
    ?.structuredContent as Record<string, unknown>;
  expect((fullFresh['action_notices'] as Record<string, unknown>)['weekly_reports']).toEqual([freshReport]);
  expect(DAY_BRIEF_INSTRUCTIONS).toContain('weekly_reports');

  // Light mode stays silent when a weekly report has no alerts and no notice is due.
  const lightQuiet = (
    await setup({ mail: quietMail, weeklyReports: [freshReport] }).call('day_brief', { mode: 'light' })
  ).result?.structuredContent as Record<string, unknown>;
  expect(lightQuiet['speak']).toEqual({ level: 'none', reasons: [] });
  expect(lightQuiet['action_notices']).not.toHaveProperty('weekly_reports');

  // An older alert-free report is omitted from subsequent morning briefs.
  const staleReport = { ...freshReport, published_at: '2026-10-19T10:00:00Z' };
  const fullStale = (await setup({ mail: quietMail, weeklyReports: [staleReport] }).call('day_brief', {})).result
    ?.structuredContent as Record<string, unknown>;
  expect(fullStale['action_notices']).not.toHaveProperty('weekly_reports');

  // Non-empty alerts wake light mode immediately even if published earlier.
  const alertReport = { ...staleReport, alerts: ['Synthetic companion failure'] };
  const lightAlert = (
    await setup({ mail: quietMail, weeklyReports: [alertReport] }).call('day_brief', { mode: 'light' })
  ).result?.structuredContent as Record<string, unknown>;
  expect(lightAlert['speak']).toEqual({ level: 'light', reasons: ['weekly_report_alert'] });
  expect((lightAlert['action_notices'] as Record<string, unknown>)['weekly_reports']).toEqual([alertReport]);
});

const HOUR_MS = 3_600_000;

function delayedBriefs() {
  const records = createTestRecords();
  const reports = new RunReportStore(createTestWorkStorage());
  const first = Date.parse('2026-10-18T15:00:00Z');
  records.schedules.sync(
    'chan',
    [
      {
        trigger_id: 'first',
        name: 'Synthetic morning',
        cron: '0 15 * * *',
        enabled: true,
        task: 'morning',
        evidence: 'day_brief',
      },
    ],
    first - 24 * HOUR_MS,
  );
  records.texts.set('ops', 'Original.', null, first - 24 * HOUR_MS);
  const iso = (offset: number) => new Date(first + offset).toISOString();
  const read = async (offset: number, input: Record<string, string> = {}) => {
    const { call } = setup({ records, reports, now: new Date(first + offset) });
    return (await call('day_brief', input)).result?.structuredContent;
  };
  const finish = (offset: number) => records.schedules.finish('morning', 'done', null, first + offset + 120_000);
  const leave = (offset: number) => {
    records.texts.set('ops', 'Updated.', null, first + offset);
    reports.report(
      { run: 'weekly_upkeep', day: iso(offset).slice(0, 10), summary: 'Synthetic.' },
      new Date(first + offset),
    );
  };
  return { read, finish, iso, leave };
}

it.each([
  [24 * HOUR_MS + 120_000, 60_000],
  [27 * HOUR_MS, HOUR_MS],
  [48 * HOUR_MS, 5 * HOUR_MS],
])('keeps a report and task edit across a gap of %i ms', async (offset, change) => {
  const { read, finish, iso, leave } = delayedBriefs();
  await read(0);
  finish(0);
  leave(change);
  const result = await read(offset);
  expect(result).toMatchObject({
    since: iso(0),
    run_reports: [{ summary: 'Synthetic.' }],
    task_texts_changed: [{ task: 'ops' }],
  });
  finish(offset);
  const next = await read(offset + 24 * HOUR_MS);
  expect(next).not.toHaveProperty('run_reports');
  expect(next).not.toHaveProperty('task_texts_changed');
});

it('retains the previous completed window on reads and starts of the same run', async () => {
  const { read, finish, iso, leave } = delayedBriefs();
  await read(0);
  finish(0);
  leave(HOUR_MS);
  for (const offset of [27 * HOUR_MS, 27 * HOUR_MS + 60_000, 29 * HOUR_MS]) {
    expect(await read(offset)).toMatchObject({
      since: iso(0),
      run_reports: [{ summary: 'Synthetic.' }],
      task_texts_changed: [{ task: 'ops' }],
    });
  }
  finish(29 * HOUR_MS);
  expect(await read(29 * HOUR_MS + 180_000)).toMatchObject({ since: iso(0) });
});

it('bounds catch-up to a week and respects light and explicit windows', async () => {
  const { read, finish, iso } = delayedBriefs();
  await read(0);
  finish(0);
  const late = 10 * 24 * HOUR_MS;
  expect(await read(late, { mode: 'light' })).toMatchObject({ since: iso(late - 6 * HOUR_MS) });
  expect(await read(late, { since: iso(HOUR_MS) })).toMatchObject({ since: iso(HOUR_MS) });
  expect(await read(late)).toMatchObject({ since: iso(3 * 24 * HOUR_MS) });
});

it("records the morning task's run and hands it what it goes by, on the full read only", async () => {
  const records = createTestRecords();
  expect((await setup({ records }).call('day_brief', {})).result?.structuredContent).not.toHaveProperty('schedule');
  // Due half an hour before the read.
  const morning = {
    trigger_id: 'trig_morning',
    name: 'Synthetic morning',
    cron: '0 15 * * *',
    enabled: true,
    task: 'morning',
    evidence: 'day_brief',
  } as const;
  records.schedules.sync('chan', [morning], Date.parse('2026-10-20T00:00:00Z'));
  const light = (await setup({ records }).call('day_brief', { mode: 'light' })).result?.structuredContent;
  expect(light).not.toHaveProperty('schedule');
  const full = (await setup({ records }).call('day_brief', {})).result?.structuredContent as Record<string, unknown>;
  expect(full['schedule']).toMatchObject({ task: 'morning', go: true, due_at: '2026-10-21T15:00:00.000Z', owed: [] });
  // The memory is not bound here: the brief comes all the same.
  expect(full['schedule']).toMatchObject({ memory: null });
  expect(records.schedules.view(NOW.getTime()).tasks[0]?.runs.at(-1)?.state).toBe('running');
  expect(DAY_BRIEF_INSTRUCTIONS).toContain('schedule.instructions');

  // A task whose text changed is named, so that none changes unseen; a first text is not.
  records.texts.set('morning', 'Synthetic.', null, NOW.getTime());
  expect((await setup({ records }).call('day_brief', {})).result?.structuredContent).not.toHaveProperty(
    'task_texts_changed',
  );
  records.texts.set('morning', 'Synthetic, changed.', null, NOW.getTime());
  expect((await setup({ records }).call('day_brief', {})).result?.structuredContent).toMatchObject({
    task_texts_changed: [{ task: 'morning', version: 2 }],
  });
  expect((await setup({ records }).call('day_brief', { mode: 'light' })).result?.structuredContent).not.toHaveProperty(
    'task_texts_changed',
  );
});

it('relays open agent_inbox summary in the morning brief only and never fails the brief on inbox errors', async () => {
  const inbox = new AgentInboxStore(createTestWorkStorage());
  expect((await setup({ inbox }).call('day_brief', {})).result?.structuredContent).not.toHaveProperty('inbox');
  const added = inbox.add(
    {
      kind: 'rule_proposal',
      source: 'rules_audit',
      title: 'Synthetic weekly rule proposal',
      detail: 'Long detail omitted from day_brief.',
      evidence: 'PR #12',
    },
    NOW,
  ).item;
  const full = (await setup({ inbox }).call('day_brief', {})).result?.structuredContent as Record<string, unknown>;
  expect(full['inbox']).toEqual({
    open_count: 1,
    by_kind: { suggestion: 0, rule_candidate: 0, rule_proposal: 1, owner_action: 0 },
    items: [
      {
        id: added.id,
        kind: 'rule_proposal',
        source: 'rules_audit',
        title: 'Synthetic weekly rule proposal',
        created_at: NOW.toISOString(),
      },
    ],
  });
  expect(DAY_BRIEF_INSTRUCTIONS).toContain('agent_inbox');
  expect((await setup({ inbox }).call('day_brief', { mode: 'light' })).result?.structuredContent).not.toHaveProperty(
    'inbox',
  );
  const broken = (await setup({ inbox: 'broken' }).call('day_brief', {})).result;
  expect(broken?.isError).toBeUndefined();
  expect(broken?.structuredContent).not.toHaveProperty('inbox');
});
