import { expect, it, vi } from 'vitest';
import { create } from '@ziyixi/proto/protobuf';
import { TaskSchema } from '@ziyixi/proto/tasks/ui/v1/task_pb';
import { RpcStatusError, type HttpCall, type HttpSend } from '@ziyixi/proto/http-client';
import { parseStatus } from '@ziyixi/proto/rpc-status';
import { createPlanningActions, planningTask } from '../src/api';
import { fakeActions, focusDays, focusState, json, requestUrl, sentJson } from './transport';

/** Any request ID: every write sends a fresh one (vitest types its matchers `any`). */
const REQUEST_ID: unknown = expect.any(String);

it("loads complete pages and the week with Tasks' Focus, and uses the authoritative timer etag for the next command", async () => {
  const calls: { path: string; body: Record<string, unknown> }[] = [];
  const fetcher = vi.fn<typeof fetch>((input, init) => {
    const url = requestUrl(input);
    const body = init?.body ? (sentJson(init?.body) as Record<string, unknown>) : {};
    calls.push({ path: url.pathname + url.search, body });
    if (url.pathname === '/api/tasks/v1/plan')
      return Promise.resolve(
        json({
          name: 'plan',
          time_zone: 'UTC',
          week_start: '2026-10-12',
          today: '2026-10-13',
        }),
      );
    if (url.pathname === '/api/tasks/v1/tasks')
      return Promise.resolve(
        url.searchParams.get('page_token')
          ? json({
              tasks: [
                {
                  id: 'child',
                  name: 'tasks/child',
                  title: 'A small step',
                  parent_id: 'parent',
                  stage: 'none',
                  board_stage: 'none',
                  area: 'work',
                  duration_minutes: 45,
                },
              ],
            })
          : json({
              tasks: [
                {
                  id: 'parent',
                  name: 'tasks/parent',
                  title: 'A project',
                  stage: 'committed',
                  board_stage: 'committed',
                  area: 'work',
                },
              ],
              next_page_token: 'second',
            }),
      );
    if (url.pathname === '/api/tasks/v1/focusDays')
      return Promise.resolve(
        json({
          days: focusDays(url, { '2026-10-13': ['child'] }),
          entries: [
            {
              name: 'focusEntries/morning',
              task_id: 'child',
              day: '2026-10-13',
              seconds: 1500,
              start_time: '2026-10-13T09:40:00Z',
              source: 'timer',
              area: 'work',
              etag: '1',
            },
          ],
          tasks: [
            {
              task_id: 'child',
              title: 'A small step',
              parent_id: 'parent',
              parent_title: 'A project',
              duration_minutes: 45,
            },
          ],
          today: '2026-10-13',
        }),
      );
    if (url.pathname === '/api/tasks/v1/focusTimer')
      return Promise.resolve(json({ name: 'focusTimer', state: 'idle', etag: '42' }));
    if (url.pathname === '/api/tasks/v1/focusTimer:command')
      return Promise.resolve(
        json({
          timer: {
            name: 'focusTimer',
            task_id: 'child',
            day: '2026-10-13',
            area: 'work',
            state: 'running',
            etag: '43',
            saved_seconds: 5,
            segment_start_time: '2026-10-13T12:00:00Z',
          },
        }),
      );
    return Promise.reject(new Error('Unexpected request ' + url.pathname));
  });
  const api = fakeActions(fetcher);
  expect('completeTask' in api).toBe(false);
  const { plan, focus, days } = await api.load();
  expect(days.map((day) => day.date)).toEqual([
    '2026-10-12',
    '2026-10-13',
    '2026-10-14',
    '2026-10-15',
    '2026-10-16',
    '2026-10-17',
    '2026-10-18',
  ]);
  expect(plan.tasks.map((task) => task.id)).toEqual(['parent', 'child']);
  // Every open task, steps included, in pages of 100.
  expect(calls.filter((call) => call.path.startsWith('/api/tasks/v1/tasks?')).map((call) => call.path)).toEqual([
    '/api/tasks/v1/tasks?view=all&page_size=100',
    '/api/tasks/v1/tasks?view=all&page_size=100&page_token=second',
  ]);
  expect(plan.today).toBe('2026-10-13');
  expect(focus.date).toBe('2026-10-13');
  expect(focus.taskIds).toEqual(['child']);
  expect(focus.entries).toEqual([
    {
      id: 'morning',
      taskId: 'child',
      date: '2026-10-13',
      seconds: 1500,
      startedAt: '2026-10-13T09:40:00.000Z',
      source: 'timer',
      area: 'work',
      etag: '1',
    },
  ]);
  expect(focus.tasks.child).toEqual({
    title: 'A small step',
    parentId: 'parent',
    parentTitle: 'A project',
    estimatedMinutes: 45,
    completed: false,
  });
  expect(focus.estimates.child).toBe(45);
  expect(focus.timerEtag).toBe('42');
  // One read of Tasks' today's week, which needs no other answer first.
  expect(calls.filter((call) => call.path.startsWith('/api/tasks/v1/focusDays'))).toEqual([
    {
      path: '/api/tasks/v1/focusDays?start_day=&end_day=',
      body: {},
    },
  ]);
  const timerCallsStart = calls.length;
  const confirmed = await api.timer('start', 'child', focus, { targetSeconds: 1500, area: 'work' });
  expect(confirmed).toEqual({
    timerEtag: '43',
    timer: {
      taskId: 'child',
      day: '2026-10-13',
      area: 'work',
      status: 'running',
      elapsedSeconds: 5,
      startedAt: '2026-10-13T12:00:00.000Z',
      etag: '43',
    },
  });
  expect(calls.slice(timerCallsStart)).toHaveLength(1);
  expect(calls.at(-1)!.body).toMatchObject({
    etag: '42',
    action: 'start',
    task_id: 'child',
    target_seconds: 1500,
    area: 'work',
  });

  const futureCallsStart = calls.length;
  const future = await api.load('2026-10-19');
  expect(future.plan.week).toBe('2026-10-12');
  expect(future.days.map((day) => day.date)).toEqual([
    '2026-10-19',
    '2026-10-20',
    '2026-10-21',
    '2026-10-22',
    '2026-10-23',
    '2026-10-24',
    '2026-10-25',
  ]);
  expect(future.focus.date).toBe('2026-10-13');
  expect(future.focus.taskIds).toEqual(['child']);
  // The shown week, then Tasks' today, which it leaves out.
  expect(
    calls
      .slice(futureCallsStart)
      .filter((call) => call.path.startsWith('/api/tasks/v1/focusDays'))
      .map((call) => call.path.split('?')[1]),
  ).toEqual(['start_day=2026-10-19&end_day=2026-10-25', 'start_day=2026-10-13&end_day=2026-10-13']);
});
it("reads only the selected week's seven queues, in one call, with the tasks they name, when changing weeks", async () => {
  const paths: string[] = [];
  const api = fakeActions(
    vi.fn<typeof fetch>((input) => {
      const url = requestUrl(input);
      paths.push(url.pathname);
      if (url.pathname !== '/api/tasks/v1/focusDays')
        return Promise.reject(new Error('Week selection must not scan tasks or account metadata'));
      return Promise.resolve(
        json({
          days: focusDays(url).map((day) => ({
            ...day,
            task_ids: ['synthetic-step'],
            done_task_ids: ['synthetic-completed'],
          })),
          // A done step is not in Plan's list: the week's read names it.
          tasks: [
            {
              task_id: 'synthetic-completed',
              title: 'Synthetic done step',
              parent_id: 'synthetic-outcome',
              parent_title: 'Synthetic outcome',
              duration_minutes: 30,
              completed: true,
            },
          ],
          today: '2026-10-13',
        }),
      );
    }),
  );
  const { days, tasks } = await api.loadDays('2026-10-19');
  expect(paths).toHaveLength(1);
  expect(days.map((day) => day.date)).toEqual([
    '2026-10-19',
    '2026-10-20',
    '2026-10-21',
    '2026-10-22',
    '2026-10-23',
    '2026-10-24',
    '2026-10-25',
  ]);
  expect(days.every((day) => day.taskIds[0] === 'synthetic-step')).toBe(true);
  expect(days.every((day) => day.completedTaskIds[0] === 'synthetic-completed')).toBe(true);
  expect(tasks).toEqual({
    'synthetic-completed': {
      title: 'Synthetic done step',
      parentId: 'synthetic-outcome',
      parentTitle: 'Synthetic outcome',
      estimatedMinutes: 30,
      completed: true,
    },
  });
});
it('reads one Focus day in one ListFocusDays call, with its records and the tasks they name', async () => {
  const ranges: string[] = [];
  const api = fakeActions(
    vi.fn<typeof fetch>((input) => {
      const url = requestUrl(input);
      ranges.push(url.search);
      const start = url.searchParams.get('start_day')!;
      return Promise.resolve(
        json({
          days: focusDays(url),
          entries: [
            {
              name: `focusEntries/${start}`,
              task_id: 'step',
              day: start,
              seconds: 600,
              source: 'manual',
              etag: '1',
            },
          ],
          tasks: [{ task_id: `task-${start}`, title: 'Synthetic step' }],
          today: '2026-10-19',
        }),
      );
    }),
  );
  const day = await api.readFocus('2026-10-05');
  expect(ranges).toEqual(['?start_day=2026-10-05&end_day=2026-10-05']);
  expect(day.days.map((item) => item.date)).toEqual(['2026-10-05']);
  expect(day.days[0]!.entries).toEqual([
    {
      id: '2026-10-05',
      taskId: 'step',
      date: '2026-10-05',
      seconds: 600,
      source: 'manual',
      area: 'unassigned',
      etag: '1',
    },
  ]);
  expect(Object.keys(day.tasks)).toEqual(['task-2026-10-05']);
  expect(day.today).toBe('2026-10-19');
});
it('returns a stopped timer and the record it saved without reloading the task lists', async () => {
  const fetcher = vi.fn<typeof fetch>((input, init) => {
    expect(requestUrl(input).pathname).toBe('/api/tasks/v1/focusTimer:command');
    // Only Start sends an area or a target.
    expect(sentJson(init?.body)).toEqual({
      request_id: REQUEST_ID,
      etag: '43',
      action: 'stop',
      task_id: 'child',
    });
    return Promise.resolve(
      json({
        timer: { name: 'focusTimer', state: 'idle', etag: '44' },
        entry: {
          name: 'focusEntries/session',
          task_id: 'child',
          day: '2026-10-13',
          seconds: 1500,
          start_time: '2026-10-13T12:00:00Z',
          source: 'timer',
          area: 'personal',
          etag: '1',
        },
      }),
    );
  });
  const api = fakeActions(fetcher);
  const confirmed = await api.timer('stop', 'child', focusState('43'));
  expect(confirmed).toEqual({
    timerEtag: '44',
    entry: {
      id: 'session',
      taskId: 'child',
      date: '2026-10-13',
      seconds: 1500,
      startedAt: '2026-10-13T12:00:00.000Z',
      source: 'timer',
      area: 'personal',
      etag: '1',
    },
  });
  expect(confirmed.timer).toBeUndefined();
  expect(fetcher).toHaveBeenCalledOnce();
});
it('does not present partial task pages as a complete plan', async () => {
  const api = fakeActions(
    vi.fn<typeof fetch>((input) => {
      const url = requestUrl(input);
      if (url.pathname === '/api/tasks/v1/tasks') return Promise.resolve(json({ next_page_token: 'more' }));
      if (url.pathname === '/api/tasks/v1/focusDays')
        return Promise.resolve(json({ days: focusDays(url), today: '2026-10-13' }));
      return Promise.resolve(json({ name: 'plan', today: '2026-10-13' }));
    }),
  );
  await expect(api.load()).rejects.toThrow('incomplete');
});
it('replays an uncertain timer command with the same UUID until acknowledged', async () => {
  const ids: string[] = [];
  const api = fakeActions(
    vi.fn<typeof fetch>((_input, init) => {
      ids.push((sentJson(init?.body) as { request_id: string }).request_id);
      if (ids.length === 1) return Promise.reject(new TypeError('Synthetic response loss'));
      return Promise.resolve(
        json({
          timer: { name: 'focusTimer', state: 'running', etag: '1' },
        }),
      );
    }),
  );
  const focus = focusState('0');
  await expect(api.timer('start', 'child', focus)).rejects.toThrow();
  await api.timer('start', 'child', focus);
  expect(ids[0]).toBe(ids[1]);
  // Confirmed, the same command again is a new one.
  await api.timer('start', 'child', focus);
  expect(new Set(ids).size).toBe(2);
});
it('takes the estimate from the task list and keeps a paused timer on its own day', async () => {
  let command: Record<string, unknown> = {};
  const api = fakeActions(
    vi.fn<typeof fetch>((input, init) => {
      const url = requestUrl(input);
      const path = url.pathname;
      if (path === '/api/tasks/v1/plan')
        return Promise.resolve(
          json({
            name: 'plan',
            time_zone: 'UTC',
            week_start: '2026-10-12',
            today: '2026-10-13',
          }),
        );
      if (path === '/api/tasks/v1/tasks')
        return Promise.resolve(
          json({
            tasks: [
              {
                id: 'child',
                name: 'tasks/child',
                title: 'Synthetic step',
                duration_minutes: 60,
              },
            ],
          }),
        );
      if (path === '/api/tasks/v1/focusDays')
        return Promise.resolve(
          json({
            days: focusDays(url, { '2026-10-13': ['child'] }),
            today: '2026-10-13',
          }),
        );
      if (path === '/api/tasks/v1/focusTimer')
        return Promise.resolve(
          json({
            name: 'focusTimer',
            task_id: 'child',
            state: 'paused',
            day: '2026-10-12',
            area: 'work',
            saved_seconds: 300,
            etag: '3',
          }),
        );
      command = sentJson(init?.body) as Record<string, unknown>;
      return Promise.resolve(
        json({
          timer: { name: 'focusTimer', state: 'running', etag: '4' },
        }),
      );
    }),
  );
  const { plan, focus } = await api.load();
  expect(plan.tasks[0]?.estimatedMinutes).toBe(60);
  expect(focus.timer).toMatchObject({
    day: '2026-10-12',
    area: 'work',
    status: 'paused',
    elapsedSeconds: 300,
  });
  await api.timer('resume', 'child', focus);
  // Tasks keeps the session's day; a resume names only the session's task.
  expect(command).toEqual({
    request_id: REQUEST_ID,
    etag: '3',
    action: 'resume',
    task_id: 'child',
  });
});
it('adds, changes and deletes a record, replaying an uncertain write with its request ID', async () => {
  const calls: { method: string; url: URL; body: unknown }[] = [];
  let lose = true;
  const api = fakeActions(
    vi.fn<typeof fetch>((input, init) => {
      const url = requestUrl(input);
      calls.push({
        method: init?.method ?? 'GET',
        url,
        body: init?.body ? sentJson(init?.body) : undefined,
      });
      if (lose) {
        lose = false;
        return Promise.reject(new TypeError('Synthetic response loss'));
      }
      if (init?.method === 'DELETE') return Promise.resolve(json({}));
      return Promise.resolve(
        json({
          name: 'focusEntries/added',
          task_id: 'step',
          day: '2026-10-12',
          seconds: init?.method === 'PATCH' ? 2400 : 900,
          source: 'manual',
          area: 'personal',
          etag: init?.method === 'PATCH' ? '2' : '1',
        }),
      );
    }),
  );
  const entry = {
    taskId: 'step',
    date: '2026-10-12',
    seconds: 900,
    area: 'personal' as const,
  };
  await expect(api.addEntry(entry)).rejects.toThrow();
  const { savedEntry } = await api.addEntry(entry);
  const [lost, added] = calls;
  expect(added!.url.searchParams.get('request_id')).toBe(lost!.url.searchParams.get('request_id'));
  expect([added!.method, added!.url.pathname, added!.body]).toEqual([
    'POST',
    '/api/tasks/v1/focusEntries',
    { task_id: 'step', day: '2026-10-12', seconds: 900, area: 'personal' },
  ]);
  expect(savedEntry).toEqual({
    id: 'added',
    ...entry,
    source: 'manual',
    etag: '1',
  });

  const changed = await api.updateEntry(savedEntry, 2400);
  const update = calls.at(-1)!;
  expect([update.method, update.url.pathname, update.body]).toEqual([
    'PATCH',
    '/api/tasks/v1/focusEntries/added',
    { seconds: 2400 },
  ]);
  expect(update.url.searchParams.get('update_mask')).toBe('seconds');
  expect(update.url.searchParams.get('etag')).toBe('1');
  expect(changed.savedEntry).toMatchObject({ seconds: 2400, etag: '2' });

  expect(await api.deleteEntry(changed.savedEntry)).toEqual({
    deletedEntry: { id: 'added', date: '2026-10-12' },
  });
  const removal = calls.at(-1)!;
  expect([removal.method, removal.url.pathname]).toEqual(['DELETE', '/api/tasks/v1/focusEntries/added']);
  expect(removal.url.searchParams.get('etag')).toBe('2');
  expect(removal.url.searchParams.get('request_id')).toMatch(/^[0-9a-f-]{36}$/u);
});

it('saves a deadline and its lead days in one UpdateTask and returns the confirmed task', async () => {
  const calls: { path: string; body: unknown }[] = [];
  const api = fakeActions(
    vi.fn<typeof fetch>((input, init) => {
      const url = requestUrl(input);
      calls.push({
        path: url.pathname + url.search.replace(/request_id=[^&]+/u, 'request_id=…'),
        body: sentJson(init?.body),
      });
      if (url.pathname === '/api/tasks/v1/tasks/child')
        return Promise.resolve(
          json({
            id: 'child',
            name: 'tasks/child',
            title: 'Synthetic step',
            stage: 'weekly',
            board_stage: 'weekly',
            deadline: '2026-10-30',
            lead_days: 7,
            etag: 'child-2',
            duration_minutes: 480,
          }),
        );
      return Promise.reject(new Error('Unexpected request ' + url.pathname));
    }),
  );
  const lead = await api.updateLead(
    {
      id: 'child',
      title: 'Synthetic step',
      parentId: '',
      projectId: '',
      area: 'work',
      stage: 'weekly',
      priority: 1,
      deadline: '',
      due: '',
      leadDays: 0,
      estimatedMinutes: 30,
      etag: 'child-1',
      mustStart: false,
      missingLead: false,
    },
    '2026-10-30',
    7,
  );
  expect(lead).toMatchObject({
    id: 'child',
    deadline: '2026-10-30',
    leadDays: 7,
    etag: 'child-2',
    // The shown estimate stays until the next complete read.
    estimatedMinutes: 30,
  });
  expect(calls).toEqual([
    {
      path: '/api/tasks/v1/tasks/child?update_mask=deadline%2Clead_days&request_id=…&etag=child-1',
      body: { deadline: '2026-10-30', lead_days: 7 },
    },
  ]);
});

it("preserves the server refusal when a Bet's new goal cannot be selected", async () => {
  const status = parseStatus(400, {
    error: {
      code: 400,
      status: 'FAILED_PRECONDITION',
      message: 'Choose an active Key Result',
      details: [
        {
          '@type': 'type.googleapis.com/google.rpc.ErrorInfo',
          reason: 'PRECONDITION_FAILED',
          domain: 'tasks.ziyixi.science',
        },
      ],
    },
  });
  if (!status) throw new Error('Synthetic goal refusal is invalid');
  const refusal = new RpcStatusError(status);
  const actions = fakeActions(() => {
    return Promise.reject(refusal);
  });
  await expect(
    actions.setWeeklyBet(
      {
        weekStart: '2026-10-12',
        area: 'work',
        text: 'Synthetic Bet',
        etag: '1',
        keyResultId: 'inactive-result',
      },
      ['key_result_id'],
    ),
  ).rejects.toBe(refusal);
});

it('writes only the requested weekly Bet field and preserves joined goal references', async () => {
  const requests: { url: URL; body: Record<string, unknown> }[] = [];
  const actions = fakeActions((url, init) => {
    requests.push({
      url,
      body: sentJson(init?.body) as Record<string, unknown>,
    });
    return Promise.resolve(
      Response.json({
        week_start: '2026-10-12',
        area: 'work',
        text: 'Synthetic Bet',
        key_result_id: 'synthetic-result',
        key_result_title: 'Synthetic annual result',
        etag: '2',
      }),
    );
  });
  const bet = {
    weekStart: '2026-10-12',
    area: 'work' as const,
    text: 'Synthetic Bet',
    etag: '1',
    keyResultId: 'synthetic-result',
  };
  const saved = await actions.setWeeklyBet(bet);
  expect(saved).toMatchObject({
    keyResultId: 'synthetic-result',
    keyResultTitle: 'Synthetic annual result',
  });
  expect(requests[0]?.url.searchParams.get('update_mask')).toBe('text');
  await actions.setWeeklyBet({ ...saved, keyResultId: '' }, ['key_result_id']);
  expect(requests[1]?.url.searchParams.get('update_mask')).toBe('key_result_id');
  // The wire profile omits default strings; the explicit mask makes this a clear.
  expect(requests[1]?.body).not.toHaveProperty('key_result_id');
});

it('preserves the native scheduled clock and time zone separately from its date and estimate', () => {
  const task = create(TaskSchema, {
    id: 'timed-quick',
    title: 'Synthetic timed Quick',
    dueDate: '2026-10-13',
    dueDatetime: '2026-10-13T04:25:00Z',
    dueTimezone: 'Asia/Tokyo',
    planningFlags: ['quick', 'task'],
    durationMinutes: 20,
  });
  expect(planningTask(task)).toMatchObject({
    due: task.dueDate,
    dueDatetime: task.dueDatetime,
    dueTimezone: task.dueTimezone,
    estimatedMinutes: 20,
    planningFlags: ['quick', 'task'],
  });
  expect(task.durationMinutes).toBe(20);
});

it("maps the recurring flag and Tasks' counter", () => {
  const counted = planningTask(
    create(TaskSchema, {
      id: 'a',
      recurrence: 'every week',
      completedCount: 4,
    }),
  );
  expect([counted.recurring, counted.completedCount]).toEqual([true, 4]);
  expect(planningTask(create(TaskSchema, { id: 'b' })).recurring).toBe(false);
});

/** The waiting task as Plan holds it: Tasks' etag, which every write goes under. */
it("reads the weekly review's two facts for the plan's week from Tasks, a zero count included", async () => {
  const calls: HttpCall[] = [];
  const answers = [
    {
      name: 'weeklyReviews/2026-10-12',
      review_task_id: 'synthetic-review',
      mail_pending_count: 0,
    },
    { name: 'weeklyReviews/2026-10-19' },
  ];
  const tasks: HttpSend = (call) => {
    calls.push(call);
    return Promise.resolve(Response.json(answers.shift()));
  };
  const actions = createPlanningActions({ tasks });
  expect(await actions.readWeeklyReview!('2026-10-12')).toEqual({
    reviewTaskId: 'synthetic-review',
    mailboxPendingCount: 0,
  });
  // Without Todofy's answer the count is unknown, not zero.
  expect(await actions.readWeeklyReview!('2026-10-19')).toEqual({
    reviewTaskId: '',
    mailboxPendingCount: undefined,
  });
  expect(calls.map((call) => call.url)).toEqual([
    '/api/tasks/v1/weeklyReviews/2026-10-12',
    '/api/tasks/v1/weeklyReviews/2026-10-19',
  ]);
});

it('starts a pomodoro in Tasks and uses its authoritative session across reload and finish', async () => {
  const calls: HttpCall[] = [];
  const running = {
    name: 'focusTimer',
    state: 'running',
    etag: 'new-version',
    task_id: 'step',
    day: '2026-10-17',
    area: 'personal',
    target_seconds: 1500,
    saved_seconds: 60,
    segment_start_time: '2026-10-17T12:00:00Z',
  };
  const send: HttpSend = (call) => {
    calls.push(call);
    const body = (call.body ? sentJson(call.body) : {}) as { action?: string };
    if (call.httpMethod === 'GET') return Promise.resolve(Response.json(running));
    return Promise.resolve(
      Response.json(
        body.action === 'finish'
          ? {
              timer: {
                name: 'focusTimer',
                state: 'idle',
                etag: 'finished',
                finished_task_id: 'step',
                finished_seconds: 1500,
              },
              entry: {
                name: 'focusEntries/pomodoro',
                task_id: 'step',
                day: '2026-10-17',
                seconds: 1500,
                source: 'timer',
                area: 'personal',
                etag: '1',
              },
            }
          : { timer: running },
      ),
    );
  };
  const api = createPlanningActions({ tasks: send });
  const focus = focusState('0', { date: '2026-10-17', taskIds: ['step'] });
  const started = await api.timer('start', 'step', focus, { targetSeconds: 1500, area: 'personal' });
  expect(calls[0]!.url).toBe('/api/tasks/v1/focusTimer:command');
  expect(JSON.parse(calls[0]!.body!)).toEqual({
    request_id: REQUEST_ID,
    etag: '0',
    action: 'start',
    task_id: 'step',
    target_seconds: 1500,
    area: 'personal',
  });
  expect(started.timer).toMatchObject({
    day: '2026-10-17',
    area: 'personal',
    mode: 'pomodoro',
    targetSeconds: 1500,
    elapsedSeconds: 60,
  });
  expect(await api.readTimer!()).toEqual(started);
  expect(calls[1]!.url).toBe('/api/tasks/v1/focusTimer');
  const finished = await api.timer('finish', 'step', { ...focus, ...started });
  expect(JSON.parse(calls.at(-1)!.body!)).toEqual({
    request_id: REQUEST_ID,
    etag: 'new-version',
    action: 'finish',
    task_id: 'step',
  });
  expect(finished).toEqual({
    timerEtag: 'finished',
    finishedPomodoro: { taskId: 'step', targetSeconds: 1500 },
    entry: {
      id: 'pomodoro',
      taskId: 'step',
      date: '2026-10-17',
      seconds: 1500,
      source: 'timer',
      area: 'personal',
      etag: '1',
    },
  });
});

it('counts up when Start has no target, and an unassigned task starts with no area', async () => {
  const bodies: Record<string, unknown>[] = [];
  const send: HttpSend = (call) => {
    bodies.push(sentJson(call.body) as Record<string, unknown>);
    return Promise.resolve(
      Response.json({
        timer: {
          name: 'focusTimer',
          state: 'running',
          etag: '2',
          task_id: 'step',
          day: '2026-10-17',
          segment_start_time: '2026-10-17T12:00:00Z',
        },
      }),
    );
  };
  const api = createPlanningActions({ tasks: send });
  const focus = focusState('1', { date: '2026-10-17', taskIds: ['step'] });
  const started = await api.timer('start', 'step', focus, { targetSeconds: 0, area: 'unassigned' });
  // Empty strings are left off the wire, as Tasks reads "" for unassigned.
  expect(bodies[0]).toEqual({
    request_id: REQUEST_ID,
    etag: '1',
    action: 'start',
    task_id: 'step',
  });
  expect(started.timer).toEqual({
    taskId: 'step',
    day: '2026-10-17',
    area: 'unassigned',
    status: 'running',
    elapsedSeconds: 0,
    startedAt: '2026-10-17T12:00:00.000Z',
    etag: '2',
  });
});

it('sends when a Pause or Resume takes effect, keeps the pause time to the millisecond, and retries under one request ID', async () => {
  const bodies: Record<string, unknown>[] = [];
  let down = true;
  const send: HttpSend = (call) => {
    bodies.push(sentJson(call.body) as Record<string, unknown>);
    if (down) {
      down = false;
      return Promise.reject(new TypeError('Synthetic network failure'));
    }
    return Promise.resolve(
      Response.json({
        timer: {
          name: 'focusTimer',
          state: 'paused',
          etag: '3',
          task_id: 'step',
          day: '2026-10-17',
          saved_seconds: 300,
          pause_time: '2026-10-17T12:05:00.123Z',
        },
      }),
    );
  };
  const api = createPlanningActions({ tasks: send });
  const focus = focusState('2', { date: '2026-10-17', taskIds: ['step'] });
  const at = '2026-10-17T12:05:00.123Z';
  await expect(api.timer('pause', 'step', focus, { at })).rejects.toThrow('Synthetic network failure');
  const paused = await api.timer('pause', 'step', focus, { at });
  expect(bodies[0]).toEqual({
    request_id: REQUEST_ID,
    etag: '2',
    action: 'pause',
    task_id: 'step',
    effective_time: at,
  });
  // The same moment is the same request, so Tasks replays it if the first one landed.
  expect(bodies[1]).toEqual(bodies[0]);
  expect(paused.timer).toMatchObject({
    status: 'paused',
    elapsedSeconds: 300,
    pausedAt: at,
  });
  // Another moment is another request; without one, Tasks' now.
  await api.timer('pause', 'step', focus, { at: '2026-10-17T12:06:00.000Z' });
  expect(bodies[2]!.request_id).not.toBe(bodies[0]!.request_id);
  await api.timer('resume', 'step', { ...focus, timerEtag: '3' });
  expect(bodies[3]).toEqual({
    request_id: REQUEST_ID,
    etag: '3',
    action: 'resume',
    task_id: 'step',
  });
});

it('reads when a session asks and what it suggests, says Still going, and names the time a Stop saves', async () => {
  const bodies: Record<string, unknown>[] = [];
  let down = false;
  const send: HttpSend = (call) => {
    const body = sentJson(call.body) as Record<string, unknown>;
    bodies.push(body);
    if (down) {
      down = false;
      return Promise.reject(new TypeError('Synthetic network failure'));
    }
    const session = { task_id: 'step', day: '2026-10-17', start_time: '2026-10-17T09:00:00Z' };
    if (body.action === 'stop')
      return Promise.resolve(
        Response.json({
          timer: { name: 'focusTimer', state: 'idle', etag: '4' },
          entry: {
            ...session,
            name: 'focusEntries/session',
            seconds: 2700,
            clock_seconds: 11530,
            source: 'timer',
            area: 'work',
            etag: '1',
          },
        }),
      );
    return Promise.resolve(
      Response.json({
        timer: {
          ...session,
          name: 'focusTimer',
          state: 'running',
          etag: '3',
          saved_seconds: 300,
          segment_start_time: '2026-10-17T09:10:00Z',
          ask_after_seconds: 5400,
          suggested_seconds: 2700,
          off_computer: true,
        },
      }),
    );
  };
  const api = createPlanningActions({ tasks: send });
  const focus = focusState('2', { date: '2026-10-17', taskIds: ['step'] });
  const kept = await api.timer('keep', 'step', focus);
  expect(bodies[0]).toEqual({ request_id: REQUEST_ID, etag: '2', action: 'keep', task_id: 'step' });
  expect(kept.timer).toMatchObject({
    startedAt: '2026-10-17T09:10:00.000Z',
    sessionStartedAt: '2026-10-17T09:00:00.000Z',
    askAfterSeconds: 5400,
    suggestedSeconds: 2700,
    offComputer: true,
  });
  const asking = { ...focus, ...kept };
  down = true;
  await expect(api.timer('stop', 'step', asking, { recordedSeconds: 2700 })).rejects.toThrow('Synthetic');
  const stopped = await api.timer('stop', 'step', asking, { recordedSeconds: 2700 });
  expect(bodies[1]).toEqual({
    request_id: REQUEST_ID,
    etag: '3',
    action: 'stop',
    task_id: 'step',
    recorded_seconds: 2700,
  });
  // The same time is the same request, so Tasks replays it if the first one landed; another time is another one.
  expect(bodies[2]).toEqual(bodies[1]);
  expect(stopped.entry).toMatchObject({ seconds: 2700, clockSeconds: 11530 });
  down = true;
  await expect(api.timer('stop', 'step', asking, { recordedSeconds: 3600 })).rejects.toThrow('Synthetic');
  await api.timer('stop', 'step', asking, { recordedSeconds: 4500 });
  expect(bodies[4]!.request_id).not.toBe(bodies[3]!.request_id);
  expect(bodies[4]!.recorded_seconds).toBe(4500);
});

it("takes every estimate from the task list; Tasks' Focus read only names tasks the list leaves out", async () => {
  const send: HttpSend = ({ url }) => {
    const path = url.split('?')[0]!;
    if (path === '/api/tasks/v1/plan')
      return Promise.resolve(
        Response.json({
          name: 'plan',
          time_zone: 'UTC',
          today: '2026-10-17',
          week_start: '2026-10-12',
        }),
      );
    if (path === '/api/tasks/v1/tasks')
      return Promise.resolve(
        Response.json({
          tasks: [
            {
              id: 'step',
              name: 'tasks/step',
              kind: 'step',
              duration_minutes: 90,
            },
            { id: 'cleared', name: 'tasks/cleared', kind: 'step' },
          ],
        }),
      );
    if (path === '/api/tasks/v1/focusDays')
      return Promise.resolve(
        Response.json({
          days: [{ day: '2026-10-17', task_ids: ['step', 'cleared', 'done'] }],
          tasks: [
            { task_id: 'step', title: 'Synthetic step', duration_minutes: 90 },
            { task_id: 'cleared', title: 'Synthetic cleared step' },
            {
              task_id: 'done',
              title: 'Synthetic completed step',
              parent_id: 'outcome',
              parent_title: 'Synthetic outcome',
              duration_minutes: 20,
              completed: true,
            },
          ],
          today: '2026-10-17',
        }),
      );
    return Promise.resolve(Response.json({ name: 'focusTimer', state: 'idle', etag: '1' }));
  };
  const api = createPlanningActions({ tasks: send });
  expect('updateEstimate' in api).toBe(false);
  const result = await api.load();
  expect(result.plan.tasks[0]?.estimatedMinutes).toBe(90);
  expect(result.plan.tasks[1]?.estimatedMinutes).toBeUndefined();
  expect(result.focus.estimates).toEqual({ step: 90, cleared: 0 });
  expect(result.focus.tasks.done).toEqual({
    title: 'Synthetic completed step',
    parentId: 'outcome',
    parentTitle: 'Synthetic outcome',
    estimatedMinutes: 20,
    completed: true,
  });
});
