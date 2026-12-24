import { expect, test } from '@playwright/test';
import { pick } from './kit';
import { createResource, type SeededResource, readTask } from './seed';

test.use({ serviceWorkers: 'block', timezoneId: 'UTC' });

test('Select mode, Shift-click ranges and Select all drive bulk priority, label, date, move and delete', async ({
  page,
  request,
}) => {
  const project = await createResource(request, 'projects', {
    title: 'Synthetic bulk source',
    color: '#158fad',
  });
  const destination = await createResource(request, 'projects', {
    title: 'Synthetic bulk destination',
    color: '#a146ba',
  });
  // Before its parent by sort order alone, as the flat list had it.
  const nested = await createResource(request, 'projects', {
    title: 'Synthetic bulk subproject',
    parent_id: destination.id,
    sort_order: -1,
  });
  const section = await createResource(request, 'sections', {
    title: 'Synthetic bulk section',
    project_id: destination.id,
  });
  const label = await createResource(request, 'labels', {
    title: 'synthetic-bulk-label',
    color: '#246fe0',
  });
  const tasks: SeededResource[] = [];
  for (const index of [1, 2, 3, 4])
    tasks.push(
      await createResource(request, 'tasks', {
        title: `Synthetic bulk task ${index}`,
        project_id: project.id,
        sort_order: index,
      }),
    );
  const read = (id: string) => readTask(request, id);
  await page.clock.setFixedTime(new Date('2046-03-05T18:00:00Z'));
  await page.goto(`/#/project/${project.id}`);
  const title = (index: number) => page.getByText(`Synthetic bulk task ${index}`, { exact: true });
  await expect(title(4)).toBeVisible();
  const bar = page.getByRole('toolbar', { name: 'Selected tasks' });
  await expect(bar).toHaveCount(0);

  await page.getByRole('button', { name: 'Select tasks', exact: true }).click();
  await expect(bar).toBeVisible();
  await expect(bar.getByText('Select tasks', { exact: true })).toBeVisible();
  await expect(page.locator('.task-row .complete-button')).toHaveCount(0);
  await expect(bar.getByRole('button', { name: 'Complete', exact: true })).toBeDisabled();
  // A click selects in select mode; Shift-click adds the rows in between.
  await title(1).click();
  await title(3).click({ modifiers: ['Shift'] });
  await expect(bar.getByText('3 selected', { exact: true })).toBeVisible();
  for (const index of [1, 2, 3])
    await expect(
      page.getByRole('checkbox', {
        name: `Select Synthetic bulk task ${index}`,
        exact: true,
      }),
    ).toBeChecked();
  await expect(
    page.getByRole('checkbox', {
      name: 'Select Synthetic bulk task 4',
      exact: true,
    }),
  ).not.toBeChecked();

  await pick(bar, 'Set priority of selected tasks', 'Priority 1');
  await expect.poll(async () => (await read(tasks[2]!.id)).priority).toBe(1);
  expect((await read(tasks[3]!.id)).priority).toBe(4);
  await expect(bar.getByText('3 selected', { exact: true })).toBeVisible();
  await pick(bar, 'Add a label to selected tasks', label.title);
  await expect.poll(async () => (await read(tasks[0]!.id)).label_ids).toEqual([label.id]);

  await bar.getByRole('button', { name: 'Date', exact: true }).click();
  const picker = page.getByRole('dialog', { name: 'Date picker', exact: true });
  await picker.getByRole('button', { name: /^Tomorrow/u }).click();
  await expect(picker).toHaveCount(0);
  await expect(bar.getByText('Select tasks', { exact: true })).toBeVisible();
  for (const task of tasks.slice(0, 3)) expect((await read(task.id)).due_date).toBe('2046-03-06');
  expect((await read(tasks[3]!.id)).due_date ?? '').toBe('');

  await bar.getByRole('button', { name: 'Select all', exact: true }).click();
  await expect(bar.getByText('4 selected', { exact: true })).toBeVisible();
  await page
    .getByRole('checkbox', {
      name: 'Select Synthetic bulk task 4',
      exact: true,
    })
    .click();
  // Move to… opens a single task's project picker: a search, each project's sections, then its subprojects.
  const move = bar.getByRole('combobox', { name: 'Move selected tasks: Move to…', exact: true });
  await move.click();
  const search = page.getByRole('combobox', { name: 'Search projects and sections', exact: true });
  await expect(search).toBeFocused();
  // The words for no result take no room above the results.
  await expect(page.locator('.property-empty')).toHaveCSS('height', '0px');
  const titles = await page.getByRole('option').allTextContents();
  const first = titles.indexOf(destination.title);
  expect(titles.slice(first, first + 3)).toEqual([destination.title, section.title, nested.title]);
  // The selected tasks may stand in several projects, so none is checked.
  await expect(page.getByRole('option', { selected: true })).toHaveCount(0);
  await move.click();
  await expect(search).toHaveCount(0);
  await move.click();
  await search.fill('bulk section');
  await page.getByRole('option', { name: section.title }).click();
  await expect(title(1)).toHaveCount(0);
  for (const task of tasks.slice(0, 3))
    expect(await read(task.id)).toMatchObject({ project_id: destination.id, section_id: section.id });

  await title(4).click();
  await bar.getByRole('button', { name: 'Delete', exact: true }).click();
  const confirm = page.getByRole('dialog', { name: 'Delete 1 task?', exact: true });
  await expect(confirm).toContainText('The selected task and its subtasks will be deleted.');
  await confirm.getByRole('button', { name: 'Delete task', exact: true }).click();
  await expect(title(4)).toHaveCount(0);
  expect((await request.get(`/api/tasks/v1/tasks/${tasks[3]!.id}`)).status()).toBe(404);

  // Escape leaves select mode; a plain click opens task details again.
  await page.keyboard.press('Escape');
  await expect(bar).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Select tasks', exact: true })).toHaveAttribute(
    'aria-pressed',
    'false',
  );
});
