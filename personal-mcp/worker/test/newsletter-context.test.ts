import { expect, it } from 'vitest';
import type { ActiveAgreement } from '../src/agreements.ts';
import { newsletterContext } from '../src/newsletter-context.ts';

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
  return { env: { TASKS }, queries };
}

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
  const settled: ActiveAgreement = {
    key: 'reminder.synthetic',
    kind: 'preference',
    text: 'Synthetic preference',
    decided_on: '2031-03-01',
    expires_on: null,
    mutes: ['account.todofy.'],
  };
  const context = await newsletterContext(env, () => [settled], NOW);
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
    agreements: [settled],
    unavailable: [],
  });
});

it('names a source it cannot read and still answers the other', async () => {
  const down = backend(() => new Response('synthetic outage', { status: 503 }));
  const context = await newsletterContext(down.env, () => [], NOW);
  expect([context.today.tasks, context.unavailable]).toEqual([[], ['today']]);
  const { env } = backend(() => Response.json({ tasks: [task('today', { deadline: '2031-03-12' })] }));
  const partial = await newsletterContext(env, () => Promise.reject(new Error('synthetic')), NOW);
  expect([partial.today.tasks.length, partial.agreements, partial.unavailable]).toEqual([1, [], ['agreements']]);
});
