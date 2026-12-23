import { expect, test, type Page } from '@playwright/test';
import { addDays, createTask, readFocus, stubPlanning, tasksToday, type Json } from './planning-stub';
import { readTask } from './seed';

// Focus runs on Tasks' own today in the dev server's D1, so the page keeps the real clock.
test.use({ serviceWorkers: 'block', timezoneId: 'America/Los_Angeles' });

const queue = async (day: string) => ((await readFocus(day, day)).days as Json[])[0]?.task_ids;
const notice = (page: Page) => page.locator('.notice');

test("a row's menu puts the task into today's Focus and keeps its date, and Undo takes it out", async ({
  page,
  request,
}) => {
  const today = await tasksToday();
  const due = addDays(today, 5);
  await stubPlanning(page, { tasks: [], queues: { [today]: [] } });
  const title = `Synthetic do today ${crypto.randomUUID()}`;
  const task = await createTask(request, { title, due_date: due });
  await page.goto('/#/inbox');
  const row = page.locator(`[data-task-id="${task.id}"]`);
  await row.hover();
  await row.getByRole('button', { name: /^More actions/u }).click();
  await page.getByRole('menuitem', { name: 'Do today in Focus', exact: true }).click();
  await expect(notice(page)).toContainText('Planned for today in Focus');
  expect(await queue(today)).toEqual([task.id]);
  expect(await readTask(request, task.id)).toMatchObject({ due_date: due, planning_flags: ['task'] });
  await notice(page).getByRole('button', { name: 'Undo', exact: true }).click();
  await expect(notice(page)).toContainText('Undone');
  expect(await queue(today)).toBeUndefined();
  expect((await readTask(request, task.id)).planning_flags ?? []).toEqual([]);
});

test("an empty Focus offers today's due tasks, and a step's own button plans it", async ({ page }) => {
  const today = await tasksToday();
  const [outcome, first, second] = [crypto.randomUUID(), crypto.randomUUID(), crypto.randomUUID()];
  await stubPlanning(page, {
    tasks: [
      { id: outcome, title: 'Synthetic due outcome', due_date: today },
      { id: first, title: 'Synthetic first step', kind: 'step', parent_id: outcome, sort_order: 1 },
      { id: second, title: 'Synthetic second step', kind: 'step', parent_id: outcome, sort_order: 2 },
    ],
    queues: { [today]: [] },
  });
  await page.goto('/#/focus');
  const due = page.getByRole('region', { name: 'Due today' });
  await due.getByRole('button', { name: 'Do today: Synthetic due outcome', exact: true }).click();
  await expect(page.locator(`.plus-focus-slot[data-task-id="${first}"]`)).toBeVisible();
  await expect(due).toHaveCount(0);
  await expect(notice(page)).toContainText('Next step planned for today in Focus: Synthetic first step');
  await page.goto(`/?task=${outcome}`);
  const dialog = page.getByRole('dialog');
  const steps = dialog.getByRole('region', { name: 'Steps' });
  const plan = steps.getByRole('button', { name: 'Plan Synthetic second step for today' });
  await steps.getByText('Synthetic second step').hover();
  await plan.click();
  // The page's own notice line is behind the dialog, so the dialog says it, with an Undo that can be pressed.
  const said = dialog.locator('.notice');
  await expect(said).toContainText('Planned for today in Focus');
  expect(await queue(today)).toEqual([first, second]);
  await said.getByRole('button', { name: 'Undo', exact: true }).click();
  await expect(said).toContainText('Undone');
  expect(await queue(today)).toEqual([first]);
  await page.route('**/api/tasks/v1/focusDays:moveStep**', (route) =>
    route.fulfill({
      status: 400,
      json: { error: { code: 400, status: 'FAILED_PRECONDITION', message: 'This day already has 20 steps.' } },
    }),
  );
  await plan.click();
  await expect(said).toContainText('This day already has 20 steps.');
  await said.getByRole('button', { name: 'Dismiss', exact: true }).click();
  await expect(said).toHaveCount(0);
  await dialog.getByRole('button', { name: 'More actions', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Duplicate', exact: true }).click();
  await expect(said).toContainText('Task duplicated');
});
