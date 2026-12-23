import { beginTaskDrag } from './drag';
import { expect, test } from '@playwright/test';
import { createResource, readTask } from './seed';

test.use({ serviceWorkers: 'block', timezoneId: 'UTC' });

test("Upcoming's board shows a column per day; a drag to another day changes only the date, and the layout is remembered", async ({
  page,
  request,
}) => {
  const run = crypto.randomUUID().slice(0, 8);
  const project = await createResource(request, 'projects', {
    title: `Synthetic board ${run}`,
  });
  const moving = await createResource(request, 'tasks', {
    title: `Synthetic board move ${run}`,
    project_id: project.id,
    due_date: '2046-03-06',
    deadline: '2046-03-20',
    priority: 2,
  });
  await createResource(request, 'tasks', {
    title: `Synthetic board stays ${run}`,
    project_id: project.id,
    due_date: '2046-03-06',
  });
  const read = (id: string) => readTask(request, id);
  await page.clock.setFixedTime(new Date('2046-03-05T18:00:00Z'));
  await page.goto('/#/upcoming');
  const layout = page.getByRole('group', { name: 'Upcoming layout' });
  await expect(layout.getByRole('button', { name: 'Board', exact: true })).toHaveAttribute('aria-pressed', 'true');
  const days = page.locator('.board-day');
  await expect(days).toHaveCount(7);
  await expect(days.first()).toHaveAttribute('data-date', '2046-03-05');
  await expect(days.first().locator('.board-weekday')).toHaveText('Today');
  const column = (date: string) => page.locator(`.board-day[data-date="${date}"]`);
  const title = page.getByText(moving.title, { exact: true });
  await expect(column('2046-03-06').getByText(moving.title)).toBeVisible();

  await beginTaskDrag(page, title);
  const target = column('2046-03-09');
  const box = await target.boundingBox();
  if (!box) throw new Error('Day column is not visible');
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2, {
    steps: 8,
  });
  await expect(target).toHaveClass(/is-over/);
  await page.mouse.up();
  await expect(target.getByText(moving.title, { exact: true })).toBeVisible();
  await expect.poll(async () => (await read(moving.id)).due_date).toBe('2046-03-09');
  const moved = await read(moving.id);
  expect(moved.deadline).toBe('2046-03-20');
  expect(moved.priority).toBe(2);
  expect(moved.project_id).toBe(project.id);
  await expect(column('2046-03-06').getByText(`Synthetic board stays ${run}`)).toBeVisible();
  const notice = page.locator('.notice');
  await notice.getByRole('button', { name: 'Undo', exact: true }).click();
  await expect(column('2046-03-06').getByText(moving.title, { exact: true })).toBeVisible();

  const historyState = () => page.evaluate((): unknown => window.history.state);
  const beforeAdd = await historyState();
  // A column's Add task starts on that day.
  await column('2046-03-08')
    .getByRole('button', { name: /^Add task on /u })
    .click();
  const dialog = page.getByRole('dialog', { name: 'Add task' });
  await dialog.getByRole('textbox', { name: 'Task name', exact: true }).fill(`Synthetic board added ${run}`);
  await dialog.getByRole('button', { name: 'Add task', exact: true }).click();
  await expect(dialog).toHaveCount(0);
  await expect(column('2046-03-08').getByText(`Synthetic board added ${run}`)).toBeVisible();

  await layout.getByRole('button', { name: 'List', exact: true }).click();
  await expect(days).toHaveCount(0);
  await expect(page.locator('.task-group-heading').first()).toBeVisible();
  // Closing Add task returns its history entry after the dialog disappears. A reload during that Back is aborted.
  await expect.poll(historyState).toEqual(beforeAdd);
  await page.reload();
  await expect(
    page.getByRole('group', { name: 'Upcoming layout' }).getByRole('button', { name: 'List', exact: true }),
  ).toHaveAttribute('aria-pressed', 'true');
  await expect(page.locator('.board-day')).toHaveCount(0);
});
