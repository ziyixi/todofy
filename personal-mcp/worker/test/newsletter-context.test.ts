import { expect, it } from 'vitest';
import { newsletterContext } from '../src/newsletter-context.ts';
import { remembering } from './records.ts';

const NOW = new Date('2031-03-12T13:30:00Z');

const task = (id: string, fields: Record<string, unknown> = {}) => ({
  name: `tasks/${id}`,
  id,
  title: `Synthetic ${id}`,
  priority: 2,
  ...fields,
});

function backend(answer: () => Response) {
  const queries: string[] = [];
  const TASKS = {
    fetch: (request: Request) => {
      const url = new URL(request.url);
      queries.push(url.searchParams.get('query') ?? '');
      return Promise.resolve(answer());
    },
  } as unknown as Fetcher;
  return { env: { TASKS, ...remembering(() => Response.json({})) }, queries };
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
    unavailable: [],
  });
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

it('names a source it cannot read and still answers the other', async () => {
  const down = backend(() => new Response('synthetic outage', { status: 503 }));
  const context = await newsletterContext(down.env, NOW);
  expect([context.today.tasks, context.unavailable]).toEqual([[], ['today']]);
  const { env } = backend(() => Response.json({ tasks: [task('today', { deadline: '2031-03-12' })] }));
  for (const broken of [remembering(() => new Response('', { status: 503 })), { ASSISTANT_MEMORY: undefined }]) {
    const partial = await newsletterContext({ TASKS: env.TASKS, ...broken } as typeof env, NOW);
    expect([partial.today.tasks.length, partial.agreements, partial.unavailable]).toEqual([1, [], ['agreements']]);
  }
});
