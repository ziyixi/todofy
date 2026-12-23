import { expect, test, type APIRequestContext } from '@playwright/test';
import { createResource, seedTask } from './seed';

test.use({ serviceWorkers: 'block' });

async function createTask(request: APIRequestContext, title: string) {
  await seedTask(request, { title });
}

for (const [pageName, endpoint] of [
  ['goals', 'goalCatalog'],
  ['gtd', 'gtdReport'],
] as const) {
  test(`a return refreshes ${pageName} data already on screen`, async ({ page }) => {
    const reads: string[] = [];
    await page.clock.install();
    page.on('response', (response) => {
      if (new URL(response.url()).pathname === `/api/tasks/v1/${endpoint}`) reads.push(response.url());
    });
    await page.goto(`/#/${pageName}`);
    await expect.poll(() => reads.length).toBe(1);
    await page.evaluate(() => {
      Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' });
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await page.clock.fastForward(61000);
    await page.evaluate(() => {
      Reflect.deleteProperty(document, 'visibilityState');
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await expect.poll(() => reads.length).toBe(2);
  });
}

test('a successful list retry also clears a failed catalog', async ({ page, request }) => {
  const title = 'Synthetic reconnect ' + crypto.randomUUID();
  await createTask(request, title);
  await page.route('**/api/tasks/v1/catalog**', (route) => route.abort('internetdisconnected'), { times: 1 });
  await page.route('**/api/tasks/v1/tasks?*', (route) => route.abort('internetdisconnected'), { times: 1 });
  await page.goto('/#/inbox');
  await expect(page.locator('.list-view').getByRole('alert')).toBeVisible();
  await expect(page.getByRole('alert')).toHaveCount(1);
  await page.getByRole('button', { name: 'Retry' }).click();
  await expect(page.getByRole('button', { name: title, exact: true })).toBeVisible();
  await expect(page.getByRole('alert')).toHaveCount(0);
});

test('search keeps its previous result while the next real result is pending', async ({ page, request }) => {
  const prefix = crypto.randomUUID();
  const before = `Search before ${prefix}`;
  const after = `Search after ${prefix}`;
  await createTask(request, before);
  await createTask(request, after);
  await page.goto('/#/search');
  const search = page.getByRole('textbox', {
    name: 'Search tasks',
    exact: true,
  });
  await search.fill(before);
  await expect(page.getByRole('button', { name: before, exact: true })).toBeVisible();

  let release!: () => void;
  let requested!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const started = new Promise<void>((resolve) => {
    requested = resolve;
  });
  await page.route('**/api/tasks/v1/tasks?*', async (route) => {
    const url = new URL(route.request().url());
    if (route.request().method() === 'GET' && url.searchParams.get('query') === after) {
      requested();
      await held;
    }
    await route.continue();
  });
  await search.fill(after);
  await started;
  try {
    await expect(page.getByRole('button', { name: before, exact: true })).toBeVisible();
    await expect(page.getByRole('heading', { name: 'No matching tasks', exact: true })).toHaveCount(0);
  } finally {
    release();
  }
  await expect(page.getByRole('button', { name: after, exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: before, exact: true })).toHaveCount(0);
});

test('empty search stays quiet and category counts update after a task completes', async ({ page, request }) => {
  const title = `Synthetic count project ${crypto.randomUUID()}`;
  const project = await createResource(request, 'projects', { title });
  const taskTitle = `Synthetic count task ${crypto.randomUUID()}`;
  await seedTask(request, { title: taskTitle, project_id: project.id });
  const searchRequests: string[] = [];
  page.on('request', (pending) => {
    const url = new URL(pending.url());
    if (url.pathname === '/api/tasks/v1/tasks' && url.searchParams.get('view') === 'search')
      searchRequests.push(url.searchParams.get('query') ?? '');
  });
  await page.goto('/#/search');
  await expect(page.getByRole('heading', { name: 'Find a task', exact: true })).toBeVisible();
  await expect(page.getByRole('alert')).toHaveCount(0);
  expect(searchRequests).toEqual([]);
  const projectLink = page.locator('.sidebar').getByRole('link', { name: title, exact: true });
  await expect(projectLink.locator('.category-count')).toHaveText('1');
  await projectLink.click();
  const row = page.locator('.task-row').filter({
    has: page.getByRole('button', { name: taskTitle, exact: true }),
  });
  await row.getByRole('button', { name: `Complete ${taskTitle}`, exact: true }).click();
  await expect(projectLink.locator('.category-count')).toHaveCount(0);
  await page.getByRole('button', { name: 'My projects', exact: true }).click();
  await expect(projectLink).toHaveCount(0);
  await page.reload();
  await expect(page.getByRole('button', { name: 'My projects', exact: true })).toHaveAttribute(
    'aria-expanded',
    'false',
  );
  await page.getByRole('button', { name: 'My projects', exact: true }).click();
  await expect(projectLink).toBeVisible();
  await page.getByRole('link', { name: 'Labels & filters', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Labels & filters', exact: true })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Projects', exact: true })).toHaveCount(0);
});
