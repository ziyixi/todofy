import { expect, test } from '@playwright/test';
import { createResource, jsonBody, type WireTask } from './seed';

test.use({ serviceWorkers: 'block', timezoneId: 'UTC' });

test("the notice's Undo reverses a completion, a priority change and a deletion with its subtask", async ({
  page,
  request,
}) => {
  const run = crypto.randomUUID();
  const task = await createResource(request, 'tasks', {
    title: `Synthetic undo ${run}`,
    priority: 4,
  });
  const parent = await createResource(request, 'tasks', {
    title: `Synthetic undo parent ${run}`,
  });
  const child = await createResource(request, 'tasks', {
    title: `Synthetic undo child ${run}`,
    parent_id: parent.id,
  });
  const read = async (id: string) => request.get(`/api/tasks/v1/tasks/${id}`);
  await page.goto('/#/inbox');
  const notice = page.locator('.notice');
  const undo = notice.getByRole('button', { name: 'Undo', exact: true });
  const row = (title: string) => page.locator('.task-row').filter({ has: page.getByText(title, { exact: true }) });

  await row(task.title)
    .getByRole('button', { name: `Complete ${task.title}`, exact: true })
    .click();
  await expect(notice).toContainText('Task completed');
  await expect(row(task.title)).toHaveCount(0);
  await undo.click();
  await expect(notice).toContainText('Undone');
  await expect(undo).toHaveCount(0);
  await expect(row(task.title)).toBeVisible();
  expect((await jsonBody<WireTask>(await read(task.id))).completed).toBeFalsy();
  const history = await jsonBody<{ completions?: unknown[] }>(
    await request.get(`/api/tasks/v1/completions?task_id=${task.id}`),
  );
  expect(history.completions ?? []).toHaveLength(0);

  await row(task.title)
    .getByRole('button', {
      name: `More actions for ${task.title}`,
      exact: true,
    })
    .click();
  await page.getByRole('menuitem', { name: 'Priority 1', exact: true }).click();
  await expect(notice).toContainText('Task updated');
  expect((await jsonBody<WireTask>(await read(task.id))).priority).toBe(1);
  await undo.click();
  await expect(notice).toContainText('Undone');
  await expect.poll(async () => (await jsonBody<WireTask>(await read(task.id))).priority).toBe(4);

  await row(parent.title)
    .getByRole('button', {
      name: `More actions for ${parent.title}`,
      exact: true,
    })
    .click();
  await page.getByRole('menuitem', { name: 'Delete', exact: true }).click();
  await page.getByRole('button', { name: 'Delete task', exact: true }).click();
  await expect(notice).toContainText('Task deleted');
  await expect(row(parent.title)).toHaveCount(0);
  expect((await read(child.id)).status()).toBe(404);
  await undo.click();
  await expect(notice).toContainText('Undone');
  await expect(row(parent.title)).toBeVisible();
  await expect(row(parent.title).getByText('0/1', { exact: true })).toBeVisible();
  expect((await read(child.id)).status()).toBe(200);

  // A task with nothing under it goes without a question. Dismiss withdraws Undo: this deletion stays.
  await row(task.title)
    .getByRole('button', {
      name: `More actions for ${task.title}`,
      exact: true,
    })
    .click();
  await page.getByRole('menuitem', { name: 'Delete', exact: true }).click();
  await expect(notice).toContainText('Task deleted');
  await expect(undo).toBeVisible();
  await notice.getByRole('button', { name: 'Dismiss', exact: true }).click();
  await expect(undo).toHaveCount(0);
  expect((await read(task.id)).status()).toBe(404);
});
