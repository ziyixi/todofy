import { expect, test, type APIRequestContext, type Page } from '@playwright/test';
import { readTodofy, seedMail } from './planning-stub';
import { readTask, jsonBody, type WireTask, type WireTaskList } from './seed';

const ORIGIN = 'http://127.0.0.1:8798';

async function write(request: APIRequestContext, path: string, data: unknown) {
  const response = await request.post(path, {
    headers: { 'x-csrf-token': '1', origin: ORIGIN },
    data,
  });
  expect(response.status()).toBe(200);
  return jsonBody<WireTask>(response);
}
const search = async (request: APIRequestContext, title: string) =>
  (
    await jsonBody<Partial<WireTaskList>>(
      await request.get(`/api/tasks/v1/tasks?view=search&include_description=true&query=${encodeURIComponent(title)}`),
    )
  ).tasks ?? [];

test('native mail creates no task until requested, replays a lost reply and deletes only mail', async ({
  page,
  request,
}) => {
  const linked = await write(request, `/api/tasks/v1/tasks?request_id=${crypto.randomUUID()}`, {
    title: 'Synthetic existing linked task',
  });
  const eventId = crypto.randomUUID();
  const oldEvent = crypto.randomUUID();
  const title = `Synthetic native mail without a task ${eventId.slice(0, 8)}`;
  await seedMail([
    {
      id: eventId,
      title,
      summary: 'The full synthetic email summary.\nNo task has been created yet.',
      receivedAt: Date.parse('2026-10-17T12:30:00Z'),
    },
    {
      id: oldEvent,
      title: 'Synthetic mail with an existing task',
      taskId: linked.id,
    },
  ]);
  const fileBodies: Record<string, unknown>[] = [];
  const forbidden: string[] = [];
  const timerReads: string[] = [];
  let delayRead = false;
  let finishRead: (() => void) | undefined;
  page.on('request', (sent) => {
    // Mail reads neither Plan nor Focus to find mail. The app's one timer read on load, which shows a running
    // session's bar on every page, is counted apart.
    if (/\/api\/tasks\/v1\/focusTimer(?:\?|$)/.test(sent.url())) timerReads.push(sent.url());
    else if (/\/api\/tasks\/v1\/(?:plan(?:\?|$)|focus)/.test(sent.url())) forbidden.push(sent.url());
  });
  await page.route('**/api/mail/v1/mailItems?*', async (route) => {
    if (delayRead)
      await new Promise<void>((resolve) => {
        finishRead = resolve;
      });
    return route.continue();
  });
  // Tasks makes the task and marks the mail; the first answer is lost on the way back.
  await page.route('**/api/tasks/v1/mailItems:convert', async (route) => {
    fileBodies.push(route.request().postDataJSON() as Record<string, unknown>);
    if (fileBodies.length > 1) return route.continue();
    await route.fetch();
    return route.abort('failed');
  });
  await page.goto('/#/mail');
  const first = page.locator('.native-mail-item').filter({ hasText: title });
  // A closed row offers quick Create task and Delete in place of its day; the full actions are in the opened card.
  await expect(first.getByRole('button', { name: `Create task from ${title}`, exact: true })).toBeAttached();
  await expect(first.getByRole('button', { name: 'Create task', exact: true })).toHaveCount(0);
  expect(await search(request, title)).toEqual([]);
  await first.getByRole('button', { name: /^Synthetic native mail without a task/ }).click();
  await expect(first).toContainText('The full synthetic email summary.');
  delayRead = true;
  await page.getByRole('button', { name: 'Refresh mail' }).click();
  await expect(first).toBeVisible();
  await expect.poll(() => Boolean(finishRead)).toBe(true);
  finishRead?.();
  delayRead = false;
  await expect(page.getByRole('button', { name: 'Refresh mail' })).toBeEnabled();
  await page.setViewportSize({ width: 360, height: 740 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await first.getByRole('button', { name: 'Create task', exact: true }).click();
  await expect(page.getByRole('alert')).toBeVisible();
  await first.getByRole('button', { name: 'Retry', exact: true }).click();
  await expect(first).toHaveCount(0);
  expect(fileBodies).toHaveLength(2);
  expect(fileBodies[1]).toEqual(fileBodies[0]);
  const [persisted, ...more] = await search(request, title);
  expect(more).toEqual([]);
  if (!persisted) throw new Error('The converted mail task was not found.');
  expect(persisted.description).toContain(`Mail Hero event: ${eventId}`);
  expect((await readTodofy()).mail[0]).toMatchObject({
    id: eventId,
    pending: false,
    taskId: persisted.id,
  });
  await page
    .getByRole('button', {
      name: 'Delete mail Synthetic mail with an existing task',
      exact: true,
    })
    .click();
  const confirm = page.getByRole('dialog', {
    name: 'Delete email?',
    exact: true,
  });
  await expect(confirm).toContainText('Existing tasks stay.');
  await confirm.getByRole('button', { name: 'Delete mail', exact: true }).click();
  await expect(page.getByText('No mail to review', { exact: true })).toBeVisible();
  expect((await readTodofy()).mail.map((mail) => mail.id)).toEqual([eventId]);
  expect((await request.get(`/api/tasks/v1/tasks/${linked.id}`)).status()).toBe(200);
  expect(forbidden).toEqual([]);
  expect(timerReads).toHaveLength(1);
});

async function scrolledMail(page: Page) {
  await page.setViewportSize({ width: 390, height: 760 });
  const mail = Array.from({ length: 35 }, (_, index) => ({
    id: crypto.randomUUID(),
    title: `Synthetic mail ${index}`,
    summary: `Full text ${index}`,
  }));
  await seedMail(mail);
  await page.goto('/#/mail');
  const row = (n: number) => page.locator('.native-mail-item').filter({ hasText: `Synthetic mail ${n}` });
  await row(26)
    .getByRole('button', { name: /^Synthetic mail 26/u })
    .click();
  await expect(row(26)).toContainText('Full text 26');
  await row(26).scrollIntoViewIfNeeded();
  const scroll = () => page.evaluate(() => window.scrollY);
  const position = await scroll();
  expect(position).toBeGreaterThan(0);
  return { row, mail, scroll, position };
}

test('the scrolled mail list keeps an open row on return', async ({ page }) => {
  const { row, mail, scroll, position } = await scrolledMail(page);
  await seedMail([...mail, { id: crypto.randomUUID(), title: 'New on return' }]);
  await page.evaluate(() => window.dispatchEvent(new Event('online')));
  await expect(page.getByText('New on return', { exact: true })).toBeAttached();
  await expect(row(26)).toContainText('Full text 26');
  expect(await scroll()).toBe(position);
});

test('the scrolled mail list reports the latest action in view', async ({ page }) => {
  const { row, mail } = await scrolledMail(page);
  await row(26).getByRole('button', { name: 'Create task', exact: true }).click();
  const notice = page.getByRole('status').filter({ hasText: 'Task created in Inbox' });
  await expect(notice).toBeInViewport();
  await expect(notice.getByRole('button', { name: 'Undo' })).toHaveCount(0);
  await notice.getByRole('button', { name: 'Open' }).click();
  const details = page.getByRole('dialog', { name: 'Task details' });
  await expect(details.getByRole('textbox', { name: 'Task name', exact: true })).toHaveValue(mail[26]!.title);
  await details.getByRole('button', { name: 'Close dialog' }).click();
  const file = async (n: number) => {
    await row(n)
      .getByRole('button', { name: new RegExp(`^Synthetic mail ${n}`, 'u') })
      .click();
    await row(n).getByRole('button', { name: 'Create task', exact: true }).click();
  };
  await file(27);
  await expect(notice).toBeInViewport();
  await page.route('**/api/tasks/v1/mailItems:convert', (route) => route.fulfill({ status: 503, body: '' }));
  await file(28);
  await expect(page.getByRole('alert')).toBeInViewport();
  await expect(notice).toHaveCount(0);
});

test('a failed Load more stays beside its retry at the bottom of Mail', async ({ page }) => {
  await seedMail(Array.from({ length: 32 }, (_, index) => ({ id: crypto.randomUUID(), title: `Paged mail ${index}` })));
  let attempts = 0;
  await page.route('**/api/mail/v1/mailItems?*', async (route) => {
    if (new URL(route.request().url()).searchParams.get('page_token')) {
      if (++attempts === 1) return route.fulfill({ status: 503, body: '' });
      return route.continue();
    }
    const response = await route.fetch();
    const body = await jsonBody<{ mail_items: unknown[] }>(response);
    return route.fulfill({ response, json: { mail_items: body.mail_items.slice(0, 31), next_page_token: 'more' } });
  });
  await page.goto('/#/mail');
  const more = page.getByRole('button', { name: 'Load more' });
  await more.click();
  await expect(page.getByRole('alert')).toBeInViewport();
  await expect(more).toBeInViewport();
  await more.click();
  await expect(page.getByText('Paged mail 31', { exact: true })).toBeVisible();
  await expect(page.getByRole('alert')).toHaveCount(0);
});

test('a definite mail conflict permits a fresh request after refresh, with the saved category', async ({
  page,
  request,
}) => {
  const labelTitle = `SyntheticMailShortcut${crypto.randomUUID().slice(0, 6)}`;
  const label = await write(request, `/api/tasks/v1/labels?request_id=${crypto.randomUUID()}`, { title: labelTitle });
  const eventId = crypto.randomUUID();
  const mail = { id: eventId, title: 'Synthetic conflicting email' };
  await seedMail([mail]);
  const bodies: Record<string, unknown>[] = [];
  page.on('request', (sent) => {
    if (sent.url().endsWith('/api/tasks/v1/mailItems:convert'))
      bodies.push(sent.postDataJSON() as Record<string, unknown>);
  });
  await page.goto('/#/mail');
  await page.getByRole('button', { name: 'Mail categories', exact: true }).click();
  const settings = page.getByRole('dialog', {
    name: 'Mail categories',
    exact: true,
  });
  await settings.getByRole('button', { name: 'Add a category', exact: true }).click();
  await settings.getByRole('button', { name: 'Label 1:' }).click();
  await page.getByRole('option', { name: labelTitle, exact: true }).click();
  await settings.getByRole('button', { name: 'Priority 1:' }).click();
  await page.getByRole('option', { name: 'P2', exact: true }).click();
  await settings.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(settings).not.toBeVisible();
  await page.getByRole('button', { name: /^Synthetic conflicting email/u }).click();
  const shortcut = page.getByRole('button', {
    name: `${labelTitle} · P2`,
    exact: true,
  });
  await expect(shortcut).toBeVisible();
  // Reopened, the dialog reads the saved set from Tasks.
  await page.getByRole('button', { name: 'Mail categories', exact: true }).click();
  await expect(settings.getByRole('button', { name: 'Label 1:' })).toHaveAccessibleName(`Label 1: ${labelTitle}`);
  await expect(settings.getByRole('button', { name: 'Priority 1:' })).toHaveAccessibleName('Priority 1: P2');
  await page.keyboard.press('Escape');
  await expect(settings).not.toBeVisible();
  // The mail changes in Todofy after the page read it.
  await seedMail([{ ...mail, version: 1 }]);
  await shortcut.click();
  await expect(page.getByRole('alert')).toContainText('changed');
  await page.getByRole('button', { name: 'Refresh mail' }).click();
  await expect(page.getByRole('button', { name: 'Refresh mail' })).toBeEnabled();
  await shortcut.click();
  await expect(page.getByText('No mail to review', { exact: true })).toBeVisible();
  expect(bodies).toHaveLength(2);
  expect(bodies[0]?.etag).not.toBe(bodies[1]?.etag);
  expect(bodies[0]?.request_id).not.toBe(bodies[1]?.request_id);
  const [converted] = (await readTodofy()).mail;
  const task = await readTask(request, String(converted?.taskId));
  expect(task).toMatchObject({
    title: 'Synthetic conflicting email',
    label_ids: [label.id],
    priority: 2,
  });
});

test('a filed email summary remains accessible by its link after leaving pending Mail', async ({ page }) => {
  const id = crypto.randomUUID();
  const fullSummary = 'Synthetic full detail.\n'.repeat(900) + 'This final paragraph was beyond the task copy.';
  await seedMail([
    {
      id,
      title: 'Synthetic filed mail',
      summary: fullSummary,
      pending: false,
      taskId: 'synthetic-filed-task',
    },
  ]);
  await page.goto(`/?mail=${id}#/mail`);
  const summary = page.getByRole('dialog', {
    name: 'Mail summary',
    exact: true,
  });
  await expect(summary).toContainText('This final paragraph was beyond the task copy.');
  await expect(page.locator('.native-mail-item')).toHaveCount(0);
  await summary.getByRole('button', { name: 'Close', exact: true }).click();
  await expect(summary).not.toBeVisible();
  expect(new URL(page.url()).searchParams.has('mail')).toBe(false);
  expect(new URL(page.url()).hash).toBe('#/mail');
});
