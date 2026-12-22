import { afterEach, expect, it, vi } from 'vitest';
import { create } from '@ziyixi/proto/protobuf';
import { TaskSchema } from '@ziyixi/proto/tasks/ui/v1/task_pb';
import type { HttpCall, HttpSend } from '@ziyixi/proto/http-client';
import { createPlanningActions, planningTask } from '../src/api';
import type { PlanningTask } from '../src/model';
import { fakeActions, focusQueues, refused, requestUrl, sentJson, tasksStub } from './transport';

afterEach(() => {
  vi.useRealTimers();
});

/** A task as Plan holds it, with Tasks' order and etag. */
const heldOrderTask = (task: { id: string; parent_id?: string; sort_order: number; etag: string }) =>
  planningTask(
    create(TaskSchema, {
      id: task.id,
      name: `tasks/${task.id}`,
      parentId: task.parent_id ?? '',
      sortOrder: task.sort_order,
      etag: task.etag,
    }),
  );

it('writes same-day sorting, cross-day movement, pool placement and removal as one MoveFocusStep each', async () => {
  const queues = new Map([
    ['2026-10-13', ['other', 'a', 'b']],
    ['2026-10-14', ['other-two', 'c']],
  ]);
  const move = focusQueues(queues);
  const requests: {
    path: string;
    method: string;
    body: Record<string, string>;
  }[] = [];
  const api = fakeActions((input, init) => {
    const url = requestUrl(input);
    const body = init?.body ? (sentJson(init?.body) as Record<string, string>) : {};
    requests.push({ path: url.pathname, method: init?.method ?? 'GET', body });
    if (url.pathname === '/api/tasks/v1/focusDays:moveStep') {
      const answer = move(body as Parameters<typeof move>[0]);
      return Promise.resolve(
        'error' in answer
          ? Response.json(
              {
                error: {
                  code: 400,
                  status: 'FAILED_PRECONDITION',
                  message: answer.error,
                },
              },
              { status: 400 },
            )
          : Response.json(answer),
      );
    }
    return Promise.reject(new Error(`Unexpected request: ${url.pathname}`));
  });
  const day = (date: string) => ({ date, taskIds: [], completedTaskIds: [] });
  const tuesday = day('2026-10-13');
  const wednesday = day('2026-10-14');
  const thursday = day('2026-10-15');

  expect(await api.moveTaskToDay('b', tuesday, tuesday, 'a')).toEqual([
    { date: tuesday.date, taskIds: ['other', 'b', 'a'], completedTaskIds: [] },
  ]);
  expect(await api.moveTaskToDay('a', tuesday, wednesday, 'c')).toEqual([
    { date: tuesday.date, taskIds: ['other', 'b'], completedTaskIds: [] },
    {
      date: wednesday.date,
      taskIds: ['other-two', 'a', 'c'],
      completedTaskIds: [],
    },
  ]);
  expect(await api.moveTaskToDay('d', undefined, thursday)).toEqual([
    { date: thursday.date, taskIds: ['d'], completedTaskIds: [] },
  ]);
  expect(await api.moveTaskToDay('e', undefined, tuesday)).toEqual([
    { date: tuesday.date, taskIds: ['other', 'b', 'e'], completedTaskIds: [] },
  ]);
  expect(await api.removeFromDay('other', tuesday.date)).toEqual([
    { date: tuesday.date, taskIds: ['b', 'e'], completedTaskIds: [] },
  ]);
  // A drop on itself writes nothing.
  const noOpStart = requests.length;
  expect(await api.moveTaskToDay('b', tuesday, tuesday, 'b')).toEqual([]);
  expect(requests).toHaveLength(noOpStart);
  expect(
    requests.map(({ method, path, body }) => {
      const { request_id: requestId, ...rest } = body;
      expect(requestId).toMatch(/^[0-9a-f-]{36}$/u);
      return [method, path, rest];
    }),
  ).toEqual([
    [
      'POST',
      '/api/tasks/v1/focusDays:moveStep',
      {
        task_id: 'b',
        source_day: '2026-10-13',
        destination_day: '2026-10-13',
        before_task_id: 'a',
      },
    ],
    [
      'POST',
      '/api/tasks/v1/focusDays:moveStep',
      {
        task_id: 'a',
        source_day: '2026-10-13',
        destination_day: '2026-10-14',
        before_task_id: 'c',
      },
    ],
    ['POST', '/api/tasks/v1/focusDays:moveStep', { task_id: 'd', destination_day: '2026-10-15' }],
    ['POST', '/api/tasks/v1/focusDays:moveStep', { task_id: 'e', destination_day: '2026-10-13' }],
    ['POST', '/api/tasks/v1/focusDays:moveStep', { task_id: 'other', source_day: '2026-10-13' }],
  ]);
  // Each confirmed move had its own request ID.
  expect(new Set(requests.map(({ body }) => body.request_id)).size).toBe(5);
  // Tasks' refusal reaches the caller, and nothing is changed in the meantime.
  await expect(api.removeFromDay('other', tuesday.date)).rejects.toThrow('This step has moved.');
});

it('retries a move whose answer was lost with the same request ID', async () => {
  const ids: string[] = [];
  const api = fakeActions((_input, init) => {
    ids.push((sentJson(init?.body) as { request_id: string }).request_id);
    if (ids.length === 1) return Promise.reject(new TypeError('Synthetic response loss'));
    return Promise.resolve(Response.json({ days: [{ day: '2026-10-13', task_ids: ['a'] }] }));
  });
  const day = (date: string) => ({ date, taskIds: [], completedTaskIds: [] });
  await expect(api.moveTaskToDay('a', undefined, day('2026-10-13'))).rejects.toThrow();
  await api.moveTaskToDay('a', undefined, day('2026-10-13'));
  // A different move is a different request.
  await api.moveTaskToDay('a', undefined, day('2026-10-14'));
  expect(ids[1]).toBe(ids[0]);
  expect(ids[2]).not.toBe(ids[0]);
});

it('makes the same move or record a new request once its lost answer is minutes old', async () => {
  vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-10-13T12:00:00Z') });
  const ids: string[] = [];
  const api = fakeActions((input, init) => {
    const { request_id: sent } = (sentJson(init?.body) ?? {}) as { request_id?: string };
    ids.push(sent ?? requestUrl(input).searchParams.get('request_id') ?? '');
    // Every first try of the two is lost.
    if (ids.length % 3 === 1) return Promise.reject(new TypeError('Synthetic response loss'));
    return Promise.resolve(
      Response.json(
        requestUrl(input).pathname.endsWith('/focusEntries')
          ? { name: 'focusEntries/added', task_id: 'a', day: '2026-10-13', seconds: 900, source: 'manual', etag: '1' }
          : { days: [{ day: '2026-10-13', task_ids: ['a'] }] },
      ),
    );
  });
  const move = () => api.moveTaskToDay('a', undefined, { date: '2026-10-13', taskIds: [], completedTaskIds: [] });
  const add = () => api.addEntry({ taskId: 'a', date: '2026-10-13', seconds: 900, area: 'work' });
  for (const write of [move, add]) {
    ids.length = 0;
    await expect(write()).rejects.toThrow();
    vi.setSystemTime(Date.now() + 10 * 60_000);
    await write();
    await write();
    expect(new Set(ids).size).toBe(3);
  }
});

it('creates each new step in Tasks, in order, under IDs fixed for its add, and answers their IDs', async () => {
  const requests: { path: string; body: Record<string, unknown> }[] = [];
  let lose = true;
  const api = fakeActions((input, init) => {
    const url = requestUrl(input);
    const body = init?.body ? (sentJson(init?.body) as Record<string, unknown>) : {};
    requests.push({ path: url.pathname + url.search, body });
    if (url.pathname === '/api/tasks/v1/tasks') {
      // The second step's answer is lost once.
      if (body.title === 'Synthetic step 2' && lose) {
        lose = false;
        return Promise.reject(new TypeError('Synthetic response loss'));
      }
      return Promise.resolve(Response.json({ id: url.searchParams.get('task_id'), name: 'x' }));
    }
    if (url.pathname === '/api/tasks/v1/focusDays:moveStep')
      return Promise.resolve(
        Response.json({
          days: [{ day: body.destination_day, task_ids: [body.task_id] }],
        }),
      );
    return Promise.reject(new Error(`Unexpected request: ${url.pathname}`));
  });
  const outcome = { id: 'outcome' } as Parameters<typeof api.createSteps>[0];
  const steps = [{ title: 'Synthetic step 1', estimatedMinutes: 30 }, { title: 'Synthetic step 2' }];
  const add = '11111111-1111-4111-8111-111111111111';
  await expect(api.createSteps(outcome, steps, add)).rejects.toThrow();
  const ids = await api.createSteps(outcome, steps, add);
  expect(requests.map((request) => request.body)).toEqual([
    {
      title: 'Synthetic step 1',
      parent_id: 'outcome',
      duration_minutes: 30,
      kind: 'step',
    },
    { title: 'Synthetic step 2', parent_id: 'outcome', kind: 'step' },
    {
      title: 'Synthetic step 1',
      parent_id: 'outcome',
      duration_minutes: 30,
      kind: 'step',
    },
    { title: 'Synthetic step 2', parent_id: 'outcome', kind: 'step' },
  ]);
  // The retry resends the same task and request IDs, so Tasks replays what it already made.
  const query = (index: number) => new URLSearchParams(requests[index]!.path.split('?')[1]);
  for (const index of [0, 1])
    for (const key of ['task_id', 'request_id']) expect(query(index + 2).get(key)).toBe(query(index).get(key));
  expect(ids).toEqual([query(0).get('task_id'), query(1).get('task_id')]);
  expect(
    await api.moveTaskToDay(ids[0]!, undefined, { date: '2026-10-13', taskIds: [], completedTaskIds: [] }),
  ).toEqual([{ date: '2026-10-13', taskIds: [ids[0]], completedTaskIds: [] }]);
  // Another add is new steps.
  requests.length = 0;
  await api.createSteps(outcome, steps.slice(0, 1), '33333333-3333-4333-8333-333333333333');
  expect(query(0).get('task_id')).not.toBe(ids[0]);
});

it("maps Tasks' sibling order and the saved lane orders, and sends one reorder of the moved task's siblings under the etags Plan holds", async () => {
  const requests: { path: string; body: Record<string, unknown> }[] = [];
  const listed = [
    // b is moved before a among the siblings of one parent; c, under another parent, keeps its place.
    {
      id: 'a',
      name: 'tasks/a',
      title: 'Synthetic a',
      parent_id: 'p',
      sort_order: 1,
      etag: '1',
    },
    {
      id: 'b',
      name: 'tasks/b',
      title: 'Synthetic b',
      parent_id: 'p',
      sort_order: 2.5,
      etag: '1',
    },
    {
      id: 'c',
      name: 'tasks/c',
      title: 'Synthetic c',
      parent_id: 'q',
      sort_order: 0,
      etag: '1',
    },
  ];
  const api = fakeActions((input, init) => {
    const url = requestUrl(input);
    const body = init?.body ? (sentJson(init?.body) as Record<string, unknown>) : {};
    requests.push({ path: url.pathname + url.search, body });
    if (url.pathname === '/api/tasks/v1/plan')
      return Promise.resolve(
        Response.json({
          name: 'plan',
          week_start: '2026-10-12',
          today: '2026-10-13',
          time_zone: 'UTC',
          // A lane a later Tasks might add is not this build's.
          lane_orders: [
            { lane: 'committed', task_ids: ['b', 'a'] },
            { lane: 'someday', task_ids: ['c'] },
          ],
        }),
      );
    if (url.pathname === '/api/tasks/v1/tasks:reorder')
      return Promise.resolve(
        Response.json({
          tasks: [
            {
              ...listed[1],
              sort_order: 1,
              etag: '2',
              update_time: '2026-10-13T08:00:00Z',
            },
            { ...listed[0], sort_order: 2.5, etag: '2' },
          ],
          lane_order: { lane: 'committed', task_ids: ['b', 'a', 'c'] },
        }),
      );
    return Promise.reject(new Error(`Unexpected request: ${url.pathname}`));
  });
  expect((await api.readPlan()).laneOrders).toEqual({ committed: ['b', 'a'] });
  const [a, b, c] = listed.map(heldOrderTask);
  const result = await api.reorderTasks([b!, a!, c!], 'b', 'committed', '22222222-2222-4222-8222-222222222222');
  // No read first: Plan already holds every task's order and etag.
  expect(requests.slice(1).map((request) => request.path)).toEqual(['/api/tasks/v1/tasks:reorder']);
  expect(requests.at(-1)?.body).toEqual({
    positions: [
      { name: 'tasks/b', etag: '1', sort_order: 1 },
      { name: 'tasks/a', etag: '1', sort_order: 2.5 },
    ],
    request_id: '22222222-2222-4222-8222-222222222222',
    lane_order: { lane: 'committed', task_ids: ['b', 'a', 'c'] },
  });
  expect(
    result.reordered.map(({ id, sortOrder, childOrder, etag, updatedAt }) => ({
      id,
      sortOrder,
      childOrder,
      etag,
      updatedAt,
    })),
  ).toEqual([
    {
      id: 'b',
      sortOrder: 1,
      childOrder: 1,
      etag: '2',
      updatedAt: '2026-10-13T08:00:00.000Z',
    },
    {
      id: 'a',
      sortOrder: 2.5,
      childOrder: undefined,
      etag: '2',
      updatedAt: undefined,
    },
  ]);
  expect(result.lane).toEqual({ lane: 'committed', taskIds: ['b', 'a', 'c'] });
  // Waiting and Parked change no task: their order alone.
  requests.length = 0;
  await api.reorderTasks([a!, b!], 'a', 'waiting', '44444444-4444-4444-8444-444444444444');
  expect(requests.map((request) => [request.path, request.body])).toEqual([
    [
      '/api/tasks/v1/tasks:reorder',
      {
        positions: [],
        request_id: '44444444-4444-4444-8444-444444444444',
        lane_order: { lane: 'waiting', task_ids: ['a', 'b'] },
      },
    ],
  ]);
});

it('resends a reorder whose answer was lost as first built, and builds a refused one again', async () => {
  const bodies: unknown[] = [];
  let answer: () => Response | never = () => {
    throw new TypeError('Synthetic response loss');
  };
  const api = fakeActions((_input, init) => {
    bodies.push(sentJson(init?.body));
    return Promise.resolve(answer());
  });
  // b moves before a; Plan reads both again (etag 2) after the lost answer.
  const order = (etag: string) => ['b', 'a'].map((id) => heldOrderTask({ id, sort_order: id === 'a' ? 0 : 1, etag }));
  const request = '55555555-5555-4555-8555-555555555555';
  await expect(api.reorderTasks(order('1'), 'b', '', request)).rejects.toThrow();
  answer = () =>
    Response.json(
      {
        error: {
          code: 409,
          status: 'ABORTED',
          message: 'changed',
          details: [],
        },
      },
      { status: 409 },
    );
  await expect(api.reorderTasks(order('2'), 'b', '', request)).rejects.toThrow();
  answer = () => Response.json({});
  await api.reorderTasks(order('2'), 'b', '', request);
  const etags = bodies.map((body) => (body as { positions: { etag: string }[] }).positions[0]?.etag);
  // The lost answer's retry is the same request; once Tasks refused it, the next is built anew.
  expect(etags).toEqual(['1', '1', '2']);
});

it("sends planning switches as Task.planning_flags over the task's own, and only the masked fields", async () => {
  const requests: { path: string; body: Record<string, unknown> }[] = [];
  const api = fakeActions((input, init) => {
    const url = requestUrl(input);
    requests.push({
      path: url.searchParams.get('update_mask') ?? '',
      body: sentJson(init?.body) as Record<string, unknown>,
    });
    return Promise.resolve(Response.json({ id: 'a', name: 'tasks/a', title: 'Synthetic a' }));
  });
  const task = {
    id: 'a',
    etag: 'a-1',
    planningFlags: ['active', 'waiting'],
  } as Parameters<typeof api.updateTask>[0];
  await api.updateTask(task, { parked: true });
  await api.updateTask(task, { stage: 'monthly', parked: false });
  await api.updateTask(task, { area: 'personal' });
  expect(requests).toEqual([
    {
      path: 'planning_flags',
      body: { planning_flags: ['active', 'waiting', 'parked'] },
    },
    {
      path: 'stage,planning_flags',
      body: { stage: 'monthly', planning_flags: ['active', 'waiting'] },
    },
    {
      path: 'area',
      body: { area: 'personal' },
    },
  ]);
});

const waiter = {
  id: 'a',
  name: 'tasks/a',
  title: 'Synthetic waiter',
  etag: '3',
  dependencies: [{ prerequisite_id: 'c', title: 'Synthetic done', done: true }],
};

const heldWaiter = planningTask(create(TaskSchema, { id: 'a', name: 'tasks/a', etag: '3' }));

it("writes a dependency as the waiting task's new set in one write under the etag Plan holds, and answers the saved task", async () => {
  const saved = {
    ...waiter,
    etag: '4',
    dependencies: [...waiter.dependencies, { prerequisite_id: 'b', title: 'Synthetic open' }],
  };
  const { api, requests } = tasksStub({
    'PATCH /api/tasks/v1/tasks/a': () => Response.json(saved),
  });
  const result = await api.setDependencies(heldWaiter, ['c', 'b'], {
    id: 'b',
    restart: false,
  });
  expect(result).toMatchObject({
    forTask: 'a',
    dependencies: [
      { taskId: 'a', prerequisiteId: 'c', done: true },
      { taskId: 'a', prerequisiteId: 'b', done: false },
    ],
    task: { id: 'a', etag: '4' },
  });
  expect(requests).toEqual([
    {
      method: 'PATCH',
      path: '/api/tasks/v1/tasks/a',
      etag: '3',
      body: {
        dependencies: [{ prerequisite_id: 'c' }, { prerequisite_id: 'b' }],
      },
    },
  ]);
  // Removing sends the set without it; the wire leaves an empty set out, and the mask still names it.
  requests.length = 0;
  await api.setDependencies(heldWaiter, []);
  expect(requests.map((request) => request.path)).toEqual(['/api/tasks/v1/tasks/a']);
  expect(requests[0]?.body).toEqual({});
});

it("restarts a done dependency by removing it and adding it again, the second write under the first one's etag", async () => {
  let answer = 0;
  const { api, requests } = tasksStub({
    'PATCH /api/tasks/v1/tasks/a': () =>
      Response.json(
        ++answer === 1
          ? { ...waiter, etag: '4', dependencies: [] }
          : {
              ...waiter,
              etag: '5',
              dependencies: [{ prerequisite_id: 'c', title: 'Synthetic done' }],
            },
      ),
  });
  const result = await api.setDependencies(heldWaiter, ['c'], {
    id: 'c',
    restart: true,
  });
  expect(requests.map(({ etag, body }) => ({ etag, body }))).toEqual([
    { etag: '3', body: {} },
    { etag: '4', body: { dependencies: [{ prerequisite_id: 'c' }] } },
  ]);
  expect(result).toMatchObject({
    dependencies: [{ taskId: 'a', prerequisiteId: 'c', done: false }],
    task: { etag: '5' },
  });
});

it('says why Tasks did not add a dependency, claiming no cause the refusal does not carry', async () => {
  for (const [reason, status, message] of [
    // A cycle or the limit from another tab, or a prerequisite that is no longer open, alike.
    ['PRECONDITION_FAILED', 400, 'Not added: this dependency cannot be added now. Refresh and try again.'],
    ['NOT_FOUND', 404, 'Not added: one of these tasks is no longer active. Refresh and try again.'],
  ] as const) {
    const { api } = tasksStub({
      'PATCH /api/tasks/v1/tasks/a': () => refused(reason, status),
    });
    const error = await api
      .setDependencies(heldWaiter, ['c', 'b'], { id: 'b', restart: false })
      .catch((failure: unknown) => failure);
    // Plan shows a failed write's own message.
    expect((error as Error).message).toBe(message);
  }
});

it("deletes a Step through Tasks under Plan's etag and the same request ID on retry", async () => {
  const calls: HttpCall[] = [];
  const send: HttpSend = (call) => {
    calls.push(call);
    if (calls.length === 1) return Promise.reject(new Error('Synthetic lost response'));
    return Promise.resolve(Response.json({}));
  };
  const actions = createPlanningActions({ tasks: send });
  const task = { id: 'synthetic-step', etag: 'step-3' } as PlanningTask;
  await expect(actions.deleteTask(task, 'same-delete-request')).rejects.toThrow('Synthetic lost response');
  await actions.deleteTask(task, 'same-delete-request');
  expect(calls).toHaveLength(2);
  expect(calls[0]).toEqual(calls[1]);
  expect(calls[0]).toMatchObject({
    httpMethod: 'DELETE',
    url: '/api/tasks/v1/tasks/synthetic-step?etag=step-3&request_id=same-delete-request',
  });
});
