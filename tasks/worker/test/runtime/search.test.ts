import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, expect, test } from 'vitest';
import { startHarness, type Harness } from './harness.ts';

let harness: Harness;
let project: string;
let label: string;

interface Listed {
  tasks?: { id: string; title: string }[];
  next_page_token?: string;
  completed_match_count?: number;
}
async function create(collection: string, body: Record<string, unknown>): Promise<string> {
  const response = await harness.mutate('POST', `/api/tasks/v1/${collection}?request_id=${randomUUID()}`, body);
  expect(response.status, await response.clone().text()).toBe(200);
  return ((await response.json()) as { id: string }).id;
}
async function list(query: string, extra: Record<string, string> = {}): Promise<Listed> {
  const response = await harness.fetch(
    `/api/tasks/v1/tasks?${new URLSearchParams({ view: 'search', query, ...extra }).toString()}`,
  );
  expect(response.status, await response.clone().text()).toBe(200);
  return response.json() as Promise<Listed>;
}
const titles = async (query: string, extra?: Record<string, string>) =>
  ((await list(query, extra)).tasks ?? []).map((task) => task.title);

beforeAll(async () => {
  harness = await startHarness();
  project = await create('projects', { title: 'Synthetic Kitchen' });
  label = await create('labels', { title: 'synthetic-errand' });
  // Newest first in the lists' own order, so that the ranks and not the order put the own words first.
  await create('tasks', { title: 'Order tiles', project_id: project, sort_order: 1 });
  await create('tasks', { title: 'Call the plumber', project_id: project, label_ids: [label], sort_order: 2 });
  await create('tasks', { title: 'Tiles for the synthetic kitchen', sort_order: 3 });
  await create('tasks', {
    title: 'Buy paint',
    description: 'Blue, for the hallway',
    label_ids: [label],
    sort_order: 4,
  });
});
afterAll(async () => {
  await harness.dispose();
});

test('finds every word in any order, in the title and the description', async () => {
  expect(await titles('hallway  PAINT')).toEqual(['Buy paint']);
  expect(await titles('plumber call')).toEqual(['Call the plumber']);
  expect(await titles('paint plumber')).toEqual([]);
});

test("finds a project's and a label's name, and lists the tasks with the words themselves first", async () => {
  expect(await titles('kitchen')).toEqual(['Tiles for the synthetic kitchen', 'Order tiles', 'Call the plumber']);
  expect(await titles('kitchen tiles')).toEqual(['Tiles for the synthetic kitchen', 'Order tiles']);
  expect(await titles('errand')).toEqual(['Call the plumber', 'Buy paint']);
  expect(await titles('errand kitchen plumber')).toEqual(['Call the plumber']);
  // Every new task starts in Inbox, so its name finds none of them.
  expect(await titles('inbox')).toEqual([]);
});

test('takes a word as text: no wildcard, quote or repeated word changes the search', async () => {
  for (const query of ['%', '_', '"', "' OR 1=1 --", '["']) expect(await titles(query), query).toEqual([]);
  expect(await titles('paint paint')).toEqual(['Buy paint']);
});

test('pages through both ranks in either direction without a gap or a repeat', async () => {
  for (const [order, want] of [
    ['sort_order asc', ['Tiles for the synthetic kitchen', 'Order tiles', 'Call the plumber']],
    ['title desc', ['Tiles for the synthetic kitchen', 'Order tiles', 'Call the plumber']],
    ['title asc', ['Tiles for the synthetic kitchen', 'Call the plumber', 'Order tiles']],
  ] as const) {
    const found: string[] = [];
    let token = '';
    do {
      const page: Listed = await list('kitchen', { page_size: '1', order_by: order, page_token: token });
      expect(page.tasks).toHaveLength(1);
      found.push(...(page.tasks ?? []).map((task) => task.title));
      token = page.next_page_token ?? '';
    } while (token && found.length < 9);
    expect(found, order).toEqual(want);
  }
});

test('says how many completed tasks match only when no open one does', async () => {
  const [open, done] = [
    await create('tasks', { title: 'Synthetic quarterly filing' }),
    await create('tasks', { title: 'Synthetic yearly filing', project_id: project }),
  ];
  const complete = async (id: string) => {
    const task = (await (await harness.fetch(`/api/tasks/v1/tasks/${id}`)).json()) as { etag: string };
    const body = { etag: task.etag, request_id: randomUUID() };
    expect((await harness.mutate('POST', `/api/tasks/v1/tasks/${id}:complete`, body)).status).toBe(200);
  };
  await complete(done);
  const some = await list('filing');
  expect(some.tasks?.map((task) => task.title)).toEqual(['Synthetic quarterly filing']);
  expect(some.completed_match_count ?? 0).toBe(0);
  await complete(open);
  expect(await list('filing')).toMatchObject({ completed_match_count: 2 });
  // The same tasks open with completed ones included; then there is nothing left to say.
  const all = await list('filing', { include_completed: 'true' });
  expect(all.tasks).toHaveLength(2);
  expect(all.completed_match_count ?? 0).toBe(0);
  expect((await list('nothing has these words')).completed_match_count ?? 0).toBe(0);
});

test('counts completed matches only for a plain search', async () => {
  const done = await create('tasks', { title: 'Synthetic attic elsewhere' });
  const { etag } = (await (await harness.fetch(`/api/tasks/v1/tasks/${done}`)).json()) as { etag: string };
  const body = { etag, request_id: randomUUID() };
  expect((await harness.mutate('POST', `/api/tasks/v1/tasks/${done}:complete`, body)).status).toBe(200);
  expect(await list('attic')).toMatchObject({ completed_match_count: 1 });
  const leaf = await create('tasks', { title: 'A task without children' });
  // A listing by ID that also says `search`: what it does not ask for is not counted, and no words are needed.
  const selectors: Record<string, string>[] = [{ parent_id: leaf }, { task_ids: leaf }, { key_result_id: 'none' }];
  for (const selector of selectors) {
    const found = await list('attic', selector);
    expect(found.tasks ?? [], Object.keys(selector)[0]).toEqual([]);
    expect(found.completed_match_count ?? 0, Object.keys(selector)[0]).toBe(0);
  }
  expect((await list('', { parent_id: leaf })).tasks ?? []).toEqual([]);
});
