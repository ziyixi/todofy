import { expect, test } from '@playwright/test';
import { addDays, createTask, readFocus, stubPlanning, tasksToday, type Json } from './planning-stub';
import { readTask } from './seed';

// Focus runs on Tasks' own today in the dev server's D1, so the page keeps the real clock.
test.use({ serviceWorkers: 'block', timezoneId: 'America/Los_Angeles' });

test("Today's overdue tasks move to one date in two clicks, and one Undo, also from another page, puts them back", async ({
  page,
  request,
}) => {
  const run = crypto.randomUUID();
  const today = await tasksToday();
  const days = [addDays(today, -1), addDays(today, -3)];
  const late: Awaited<ReturnType<typeof createTask>>[] = [];
  for (const [index, day] of days.entries())
    late.push(await createTask(request, { title: `Synthetic late ${String(index)} ${run}`, due_date: day }));
  const due = () => Promise.all(late.map(async (task) => (await readTask(request, task.id)).due_date));
  await page.goto('/#/today');
  const group = page.locator('.task-groups section').filter({
    has: page.getByRole('heading', { name: /^Overdue/u }),
  });
  for (const task of late) await expect(group.getByText(task.title, { exact: true })).toBeVisible();
  // The dev server is shared, so the group may hold other tests' overdue tasks too.
  await group.getByRole('button', { name: /^Reschedule \d+ overdue tasks$/u }).click();
  await page
    .getByRole('dialog', { name: 'Date picker', exact: true })
    .getByRole('button', { name: /^Tomorrow/u })
    .click();
  const notice = page.locator('.notice');
  await expect(notice).toContainText(/\d+ overdue tasks rescheduled/u);
  for (const task of late) await expect(page.getByText(task.title, { exact: true })).toHaveCount(0);
  await expect(page.getByRole('heading', { name: /^Overdue/u })).toHaveCount(0);
  expect(await due()).toEqual([addDays(today, 1), addDays(today, 1)]);
  // The offer stays while the owner looks somewhere else.
  await page.goto('/#/inbox');
  await expect(page.getByRole('heading', { name: 'Inbox', exact: true })).toBeVisible();
  await notice.getByRole('button', { name: 'Undo', exact: true }).click();
  await expect(notice).toContainText('Undone');
  expect(await due()).toEqual(days);
  // The next page starts without a notice that offers nothing.
  await page.goto('/#/today');
  await expect(notice).toHaveCount(0);
  for (const task of late) await expect(group.getByText(task.title, { exact: true })).toBeVisible();
  // Nothing here stays overdue for the other tests.
  await group.getByRole('button', { name: /^Reschedule \d+ overdue tasks$/u }).click();
  await page.getByRole('button', { name: /^No date/u }).click();
  await expect(notice).toContainText('rescheduled');
});

test("a step finished in Focus comes back to its day with the notice's Undo", async ({ page }) => {
  const today = await tasksToday();
  const outcome = crypto.randomUUID();
  const step = crypto.randomUUID();
  await stubPlanning(page, {
    tasks: [
      { id: outcome, title: 'Synthetic undo outcome', area: 'work', stage: 'committed' },
      { id: step, title: 'Synthetic undo step', kind: 'step', parent_id: outcome, duration_minutes: 30 },
    ],
    queues: { [today]: [step] },
  });
  const queue = async () => ((await readFocus(today, today)).days as Json[])[0];
  await page.goto('/#/focus');
  const finish = page
    .locator(`.plus-focus-slot[data-task-id="${step}"]`)
    .getByRole('button', { name: 'Complete task: Synthetic undo step' });
  await finish.click();
  const notice = page.locator('.notice');
  await expect(notice).toContainText('Task completed');
  await expect(finish).toHaveCount(0);
  expect((await queue())?.done_task_ids).toEqual([step]);
  await notice.getByRole('button', { name: 'Undo', exact: true }).click();
  await expect(notice).toContainText('Undone');
  await expect(finish).toBeVisible();
  expect((await queue())?.task_ids).toEqual([step]);
});
