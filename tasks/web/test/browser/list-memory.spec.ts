import { expect, test, type Page } from '@playwright/test';
import { createResource, jsonBody, seedTask, type WireTaskList } from './seed';

test.use({ serviceWorkers: 'block' });

const rowTitles = (page: Page) => page.locator('.task-row .task-title').allTextContents();

test('a list seen before shows its rows at once while it is read again', async ({ page, request }) => {
  const suffix = crypto.randomUUID();
  const first = await createResource(request, 'projects', { title: `Synthetic first ${suffix}` });
  const second = await createResource(request, 'projects', { title: `Synthetic second ${suffix}` });
  const title = `Synthetic kept ${suffix}`;
  await seedTask(request, { title, project_id: first.id });
  await page.goto(`/#/project/${first.id}`);
  await expect(page.getByRole('button', { name: title, exact: true })).toBeVisible();
  await page.goto(`/#/project/${second.id}`);
  await expect(page.getByRole('heading', { name: 'No tasks here', exact: true })).toBeVisible();
  // Another device adds a task meanwhile, and the next read of the first project is held.
  const added = `Synthetic added elsewhere ${suffix}`;
  await seedTask(request, { title: added, project_id: first.id });
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  let reads = 0;
  await page.route('**/api/tasks/v1/tasks?*', async (route) => {
    if (new URL(route.request().url()).searchParams.get('project_id') === first.id) {
      reads += 1;
      await held;
    }
    await route.continue();
  });
  await page.goto(`/#/project/${first.id}`);
  await expect(page.getByRole('button', { name: title, exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: added, exact: true })).toHaveCount(0);
  await expect.poll(() => reads).toBe(1);
  release();
  await expect(page.getByRole('button', { name: added, exact: true })).toBeVisible();
  expect(reads).toBe(1);
});

test('each list keeps its own sort order across lists and reloads', async ({ page, request }) => {
  const suffix = crypto.randomUUID();
  const sorted = await createResource(request, 'projects', { title: `Synthetic sorted ${suffix}` });
  const plain = await createResource(request, 'projects', { title: `Synthetic plain ${suffix}` });
  for (const project of [sorted, plain])
    for (const title of ['Beta', 'Alpha']) await seedTask(request, { title, project_id: project.id });
  await page.goto(`/#/project/${sorted.id}`);
  await expect.poll(() => rowTitles(page)).toEqual(['Beta', 'Alpha']);
  await page.getByRole('button', { name: 'Display', exact: true }).click();
  await page.getByRole('menuitemradio', { name: 'Name', exact: true }).click();
  await expect.poll(() => rowTitles(page)).toEqual(['Alpha', 'Beta']);
  await page.keyboard.press('Escape');
  await page.goto(`/#/project/${plain.id}`);
  await expect.poll(() => rowTitles(page)).toEqual(['Beta', 'Alpha']);
  await page.goto(`/#/project/${sorted.id}`);
  await expect.poll(() => rowTitles(page)).toEqual(['Alpha', 'Beta']);
  await page.reload();
  await expect.poll(() => rowTitles(page)).toEqual(['Alpha', 'Beta']);
});

test('a search finds words in any order and in the project, and opens completed matches', async ({ page, request }) => {
  const word = `w${crypto.randomUUID().slice(0, 8)}`;
  const project = await createResource(request, 'projects', { title: `Synthetic ${word}` });
  const open = await seedTask(request, { title: 'Water the synthetic plants', project_id: project.id });
  const done = await seedTask(request, { title: 'Repot the synthetic fern', project_id: project.id });
  const completed = await request.post(`/api/tasks/v1/tasks/${done.id}:complete`, {
    headers: { 'x-csrf-token': '1', origin: 'http://127.0.0.1:8798' },
    data: { etag: done.etag, request_id: crypto.randomUUID() },
  });
  expect(completed.status()).toBe(200);
  await page.goto('/#/search');
  const search = page.getByRole('textbox', { name: 'Search tasks', exact: true });
  await search.fill(`plants ${word} water`);
  await expect(page.getByRole('button', { name: open.title, exact: true })).toBeVisible();
  await search.fill(`fern ${word}`);
  await expect(page.getByRole('heading', { name: 'No open task matches', exact: true })).toBeVisible();
  await page.getByRole('button', { name: '1 completed match', exact: true }).click();
  await expect(page.getByRole('button', { name: done.title, exact: true })).toBeVisible();
});

test('a filter shows how many tasks its query finds before it is saved', async ({ page, request }) => {
  const title = `synthetic-${crypto.randomUUID().slice(0, 8)}`;
  const label = await createResource(request, 'labels', { title });
  for (const name of ['Synthetic one', 'Synthetic two'])
    await seedTask(request, { title: name, label_ids: [label.id] });
  await page.goto('/#/catalog');
  await page.getByRole('button', { name: 'Add filter', exact: true }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByRole('textbox', { name: 'Query', exact: true }).fill(`@${title}`);
  await expect(dialog.getByText('2 open tasks match', { exact: true })).toBeVisible();
  await dialog.getByRole('textbox', { name: 'Query', exact: true }).fill(`@${title} & overdue`);
  await expect(dialog.getByText('0 open tasks match', { exact: true })).toBeVisible();
  await dialog.getByRole('textbox', { name: 'Query', exact: true }).fill('@Absent');
  await expect(dialog.getByText('Unknown label @Absent', { exact: true })).toBeVisible();
  await dialog.getByRole('textbox', { name: 'Query', exact: true }).fill('#Absent');
  await expect(dialog.getByText('Unknown project #Absent', { exact: true })).toBeVisible();
});

test('the count under the title says when there are more tasks, and none after a read that failed', async ({
  page,
  request,
}) => {
  const suffix = crypto.randomUUID();
  const project = await createResource(request, 'projects', { title: `Synthetic long ${suffix}` });
  for (const title of ['One', 'Two']) await seedTask(request, { title, project_id: project.id });
  let more = true;
  let offline = true;
  await page.route('**/api/tasks/v1/tasks?*', async (route) => {
    const { searchParams } = new URL(route.request().url());
    if (offline && searchParams.get('view') === 'upcoming') return route.abort('internetdisconnected');
    if (searchParams.get('project_id') !== project.id) return route.continue();
    const response = await route.fetch();
    const body = await jsonBody<WireTaskList>(response);
    await route.fulfill({ response, json: { ...body, ...(more && { next_page_token: 'synthetic' }) } });
  });
  await page.goto(`/#/project/${project.id}`);
  const subtitle = page.locator('.view-subtitle');
  await expect(subtitle).toHaveText('2+ tasks');
  more = false;
  await page.getByRole('button', { name: 'Refresh tasks', exact: true }).click();
  await expect(subtitle).toHaveText('2 tasks');
  await page.goto('/#/upcoming');
  await expect(page.locator('.main-content').getByRole('alert')).toContainText('could not be reached');
  // The week alone: how many tasks it holds is not known.
  await expect(subtitle).toHaveText(/^\w{3} \d+ – (\w{3} )?\d+$/);
  offline = false;
  await page.getByRole('button', { name: 'Retry', exact: true }).click();
  await expect(subtitle).toHaveText(/ · \d+\+? tasks?$/);
});
