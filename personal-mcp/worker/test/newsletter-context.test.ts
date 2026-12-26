import { expect, it, vi } from 'vitest';
import { newsletterContext, type NewsletterContextEnv } from '../src/newsletter-context.ts';
import type { OpsOwnerToolEnv } from '../src/ops-owner-tools.ts';
import { remembering } from './records.ts';

const NOW = new Date('2031-03-12T13:30:00Z');

const task = (id: string, fields: Record<string, unknown> = {}) => ({
  name: `tasks/${id}`,
  id,
  title: `Synthetic ${id}`,
  priority: 2,
  ...fields,
});

const broken = (id: string, fields: Record<string, unknown> = {}) => ({
  id,
  app: 'todofy',
  title: 'Synthetic error',
  loss_text: `Synthetic loss ${id}`,
  handler: 'claude',
  repaired: false,
  opened_at: '2031-03-11T22:05:00Z',
  ...fields,
});

/** Home as it answers a light brief; `health` as on a usual day unless it says otherwise. */
function home(items: unknown[] = [], health: Record<string, unknown> = {}) {
  const modes: unknown[] = [];
  const HOME_OPS_OWNER = {
    readBrief: ({ mode }: { mode: unknown }) => {
      modes.push(mode);
      return Promise.resolve({
        broken: { items, omitted: 0 },
        health: { agent: 'normal', brief_read_at: '2031-03-12T13:00:00Z', repair_unanswered: false, ...health },
      });
    },
  } as unknown as OpsOwnerToolEnv['HOME_OPS_OWNER'];
  return { HOME_OPS_OWNER, modes };
}

function backend(answer: () => Response) {
  const queries: string[] = [];
  const TASKS = {
    fetch: (request: Request) => {
      const url = new URL(request.url);
      queries.push(url.searchParams.get('query') ?? '');
      return Promise.resolve(answer());
    },
  } as unknown as Fetcher;
  const { HOME_OPS_OWNER } = home([broken('M-1')]);
  return { env: { TASKS, HOME_OPS_OWNER, ...remembering(() => Response.json({})) }, queries };
}

const memory = (id: string, fields: Record<string, unknown> = {}) => ({
  name: `memories/${id}`,
  summary: `Synthetic ${id}`,
  topic: 'Synthetic',
  kind: 'preference',
  first_day: '2031-03-01',
  state: 'active',
  ...fields,
});

it('lists the timed tasks and the real deadlines of the week and what is planned for today, by day and time', async () => {
  const { env, queries } = backend(() =>
    Response.json({
      tasks: [
        task('planned', { due_date: '2031-03-12' }),
        task('tomorrow', { due_date: '2031-03-13' }),
        task('overdue', { due_date: '2031-03-11' }),
        task('deadline', { due_date: '2031-03-10', deadline: '2031-03-14' }),
        task('evening', { due_date: '2031-03-12', due_datetime: '2031-03-13T02:30:00Z', deadline: '2031-03-20' }),
        task('morning', { due_date: '2031-03-12', due_datetime: '2031-03-12T16:05:00Z' }),
        task('today', { deadline: '2031-03-12' }),
        task('done', { deadline: '2031-03-12', completed: true }),
        task('late', { deadline: '2031-03-11' }),
        task('far', { due_date: '2031-03-12', deadline: '2031-03-20' }),
      ],
    }),
  );
  const context = await newsletterContext(env, NOW);
  expect(queries).toEqual(['next 15 days | (deadline after: 2031-03-11 & deadline before: 2031-03-27)']);
  expect(context).toEqual({
    version: 1,
    as_of: NOW.toISOString(),
    day: '2031-03-12',
    today: {
      tasks: [
        // 16:05 and 02:30 UTC are 09:05 and 19:30 in Los Angeles, both on the 12th.
        { key: 'todo.tasks.morning', title: 'Synthetic morning', kind: 'timed', day: '2031-03-12', time: '09:05' },
        { key: 'todo.tasks.evening', title: 'Synthetic evening', kind: 'timed', day: '2031-03-12', time: '19:30' },
        // Planned for today, though its deadline is still beyond the week.
        { key: 'todo.tasks.far', title: 'Synthetic far', kind: 'planned', day: '2031-03-12', time: '' },
        { key: 'todo.tasks.planned', title: 'Synthetic planned', kind: 'planned', day: '2031-03-12', time: '' },
        { key: 'todo.tasks.today', title: 'Synthetic today', kind: 'deadline', day: '2031-03-12', time: '' },
        { key: 'todo.tasks.deadline', title: 'Synthetic deadline', kind: 'deadline', day: '2031-03-14', time: '' },
      ],
    },
    agreements: [],
    // Something is missing, but the assistant tells the owner itself.
    missing: [],
    unavailable: [],
  });
});

it('tells what the owner is missing only while nobody else does: no repair run came, or no report was read', async () => {
  const { env } = backend(() => Response.json({}));
  const items = [
    broken('M-1'),
    broken('M-2', { repaired: true }),
    // 07:59 UTC is still the day before in Los Angeles.
    broken('M-3', { opened_at: '2031-03-10T06:59:00Z', handler: null }),
    ...['M-4', 'M-5', 'M-6', 'M-7'].map((id) => broken(id)),
  ];
  const away = [
    { repair_unanswered: true },
    { brief_read_at: '2031-03-11T11:29:59Z' },
    { brief_read_at: null },
    { repair_unanswered: undefined, brief_read_at: undefined },
  ];
  for (const health of away) {
    const { HOME_OPS_OWNER, modes } = home(items, health);
    const { missing, unavailable } = await newsletterContext({ ...env, HOME_OPS_OWNER }, NOW);
    expect(missing).toEqual([
      { text: 'Synthetic loss M-1', day: '2031-03-11', time: '15:05' },
      { text: 'Synthetic loss M-3', day: '2031-03-09', time: '23:59' },
      { text: 'Synthetic loss M-4', day: '2031-03-11', time: '15:05' },
      { text: 'Synthetic loss M-5', day: '2031-03-11', time: '15:05' },
      { text: 'Synthetic loss M-6', day: '2031-03-11', time: '15:05' },
    ]);
    expect([unavailable, modes]).toEqual([[], ['light']]);
  }
  const reported = home(items, { brief_read_at: '2031-03-11T11:30:00Z' });
  expect((await newsletterContext({ ...env, ...reported }, NOW)).missing).toEqual([]);
});

it('hands over the memories meant for the newsletter, and of one that only silences reminders no word', async () => {
  const { env } = backend(() => Response.json({}));
  const pages = [
    { memories: [memory('private'), memory('told', { newsletter: true })], next_page_token: 'second' },
    {
      memories: [
        memory('quiet', { kind: 'decision', first_day: '2031-03-02', mutes: ['account.todofy.'] }),
        memory('over', { newsletter: true, state: 'expired' }),
        memory('back', { mutes: ['todo.tasks.'], state: 'retired' }),
      ],
    },
  ];
  const asked: string[] = [];
  const bound = remembering((request) => {
    asked.push(request.url);
    return Response.json(pages[asked.length - 1]);
  });
  const { agreements, unavailable } = await newsletterContext({ ...env, ...bound }, NOW);
  expect(agreements).toEqual([
    {
      key: 'quiet',
      kind: 'decision',
      text: '',
      decided_on: '2031-03-02',
      expires_on: null,
      mutes: ['account.todofy.'],
    },
    { key: 'told', kind: 'preference', text: 'Synthetic told', decided_on: '2031-03-01', expires_on: null, mutes: [] },
  ]);
  expect(unavailable).toEqual([]);
  expect(asked).toEqual([
    'https://memory.internal/api/v1/memories',
    'https://memory.internal/api/v1/memories?page_token=second',
  ]);
});

it('bounds each source separately and keeps a healthy task list when the other bindings never return', async () => {
  vi.useFakeTimers();
  try {
    const { env } = backend(() => Response.json({ tasks: [task('today', { deadline: '2031-03-12' })] }));
    const HOME_OPS_OWNER = {
      readBrief: () => new Promise<never>(() => {}),
    } as unknown as OpsOwnerToolEnv['HOME_OPS_OWNER'];
    const stuck = { fetch: () => new Promise<never>(() => {}) } as unknown as Fetcher;
    const pending = newsletterContext({ ...env, ASSISTANT_MEMORY: stuck, HOME_OPS_OWNER }, NOW);
    await vi.advanceTimersByTimeAsync(5_000);
    const result = await pending;
    expect(result.today.tasks).toHaveLength(1);
    expect(result.unavailable.toSorted()).toEqual(['agreements', 'missing']);
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    vi.useRealTimers();
  }
});

it('names a source it cannot read and still answers the other', async () => {
  const down = backend(() => new Response('synthetic outage', { status: 503 }));
  const context = await newsletterContext(down.env, NOW);
  expect([context.today.tasks, context.unavailable]).toEqual([[], ['today']]);
  const { env } = backend(() => Response.json({ tasks: [task('today', { deadline: '2031-03-12' })] }));
  const HOME_OPS_OWNER = {
    readBrief: () => Promise.reject(new Error('synthetic outage')),
  } as unknown as OpsOwnerToolEnv['HOME_OPS_OWNER'];
  const outages: [NewsletterContextEnv, string][] = [
    [{ ...env, ...remembering(() => new Response('', { status: 503 })) }, 'agreements'],
    [{ TASKS: env.TASKS, HOME_OPS_OWNER: env.HOME_OPS_OWNER }, 'agreements'],
    [{ ...env, HOME_OPS_OWNER }, 'missing'],
  ];
  for (const [outage, name] of outages) {
    const partial = await newsletterContext(outage, NOW);
    expect([partial.today.tasks.length, partial.agreements, partial.missing, partial.unavailable]).toEqual([
      1,
      [],
      [],
      [name],
    ]);
  }
});
