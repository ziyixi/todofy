import { expect, test } from '@playwright/test';
import { createResource, readTask } from './seed';

test.use({ serviceWorkers: 'block', timezoneId: 'UTC' });

test('right click Edit opens an inline quick editor that waits for the full task, then saves in one write', async ({
  page,
  request,
}) => {
  const task = await createResource(request, 'tasks', {
    title: 'Synthetic quick edit task',
    description: 'Synthetic full description line',
    due_date: '2046-05-06',
    priority: 4,
  });
  let releaseRead!: () => void;
  const readReady = new Promise<void>((resolve) => {
    releaseRead = resolve;
  });
  let held = false;
  await page.route(`**/api/tasks/v1/tasks/${task.id}`, async (route) => {
    // Hold only the quick editor's read; the save goes straight through.
    if (route.request().method() === 'GET' && !held) {
      held = true;
      await readReady;
    }
    await route.continue();
  });
  await page.goto('/#/inbox');
  const row = page.locator('.task-row').filter({ has: page.getByText(task.title, { exact: true }) });
  await row.click({ button: 'right', position: { x: 80, y: 12 } });
  await page.getByRole('menuitem', { name: 'Edit', exact: true }).click();
  const editor = page.getByRole('group', { name: `Edit ${task.title}` });
  await expect(editor).toBeVisible();
  await expect(page.getByRole('dialog', { name: 'Task details', exact: true })).toHaveCount(0);
  const name = editor.getByRole('textbox', { name: 'Task name', exact: true });
  await expect(name).toBeFocused();
  const description = editor.getByRole('textbox', {
    name: 'Description',
    exact: true,
  });
  await expect(description).toBeDisabled();
  const save = editor.getByRole('button', { name: 'Save', exact: true });
  await expect(save).toBeDisabled();
  // Typing before the read arrives is kept; the description then fills in without moving the card.
  await name.fill('Synthetic quick edit renamed');
  const before = await editor.boundingBox();
  releaseRead();
  await expect(description).toHaveValue('Synthetic full description line');
  await expect(name).toHaveValue('Synthetic quick edit renamed');
  expect(await editor.boundingBox()).toEqual(before);
  await editor.getByRole('combobox', { name: 'Priority' }).click();
  await page.getByRole('option', { name: /Priority 1/ }).click();
  await description.fill('Synthetic edited description');
  await name.focus();
  await name.press('Enter');
  await expect(editor).toHaveCount(0);
  const renamed = page.locator('.task-row').filter({
    has: page.getByText('Synthetic quick edit renamed', { exact: true }),
  });
  await expect(renamed).toBeVisible();
  await expect(renamed.locator('.task-open')).toBeFocused();
  const saved = await readTask(request, task.id);
  expect(saved.title).toBe('Synthetic quick edit renamed');
  expect(saved.description).toBe('Synthetic edited description');
  expect(saved.priority).toBe(1);
  expect(saved.due_date).toBe('2046-05-06');
});

test('Escape cancels without writing, Details opens task details, and an expanded child edits in place', async ({
  page,
  request,
}) => {
  const parent = await createResource(request, 'tasks', {
    title: 'Synthetic quick edit parent',
  });
  const child = await createResource(request, 'tasks', {
    title: 'Synthetic quick edit child',
    parent_id: parent.id,
  });
  const writes: string[] = [];
  page.on('request', (sent) => {
    if (sent.method() !== 'GET' && sent.url().includes('/api/tasks/v1/tasks')) writes.push(sent.url());
  });
  await page.goto('/#/inbox');
  const row = page.locator('.task-row').filter({ has: page.getByText(parent.title, { exact: true }) });
  await row.getByRole('button', { name: `More actions for ${parent.title}` }).click();
  await page.getByRole('menuitem', { name: 'Edit', exact: true }).click();
  let editor = page.getByRole('group', { name: `Edit ${parent.title}` });
  const name = editor.getByRole('textbox', { name: 'Task name', exact: true });
  await expect(editor.getByRole('textbox', { name: 'Description' })).toBeEnabled();
  await name.fill('Synthetic discarded rename');
  await name.press('Escape');
  await expect(editor).toHaveCount(0);
  await expect(row).toBeVisible();
  expect(writes).toEqual([]);

  await row.click({ button: 'right', position: { x: 80, y: 12 } });
  await page.getByRole('menuitem', { name: 'Edit', exact: true }).click();
  await editor.getByRole('button', { name: 'Details' }).click();
  await expect(page.getByRole('dialog', { name: 'Task details', exact: true })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('dialog', { name: 'Task details', exact: true })).toHaveCount(0);

  await row.getByRole('button', { name: `Expand subtasks for ${parent.title}` }).click();
  const childRow = page.locator('.task-row.is-nested').filter({ has: page.getByText(child.title, { exact: true }) });
  await childRow.click({ button: 'right', position: { x: 80, y: 12 } });
  await page.getByRole('menuitem', { name: 'Edit', exact: true }).click();
  editor = page.getByRole('group', { name: `Edit ${child.title}` });
  await expect(editor.getByRole('textbox', { name: 'Description' })).toBeEnabled();
  await editor.getByRole('textbox', { name: 'Task name', exact: true }).fill('Synthetic quick edit child renamed');
  await editor.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(editor).toHaveCount(0);
  await expect(
    page.locator('.task-row.is-nested').getByText('Synthetic quick edit child renamed', { exact: true }),
  ).toBeVisible();
  const saved = await readTask(request, child.id);
  expect(saved.title).toBe('Synthetic quick edit child renamed');
  expect(saved.parent_id).toBe(parent.id);
});

test('what is typed in the quick editor or a subtask line is saved when the page changes', async ({
  page,
  request,
}) => {
  const parent = await createResource(request, 'tasks', { title: 'Synthetic left parent' });
  await createResource(request, 'tasks', { title: 'Synthetic left child', parent_id: parent.id });
  await page.goto('/#/inbox');
  const row = page.locator('.task-row').filter({ has: page.getByText(parent.title, { exact: true }) });
  await row.getByRole('button', { name: `Expand subtasks for ${parent.title}` }).click();
  const branch = page.getByRole('list', { name: `Subtasks of ${parent.title}` });
  await branch.getByRole('button', { name: 'Add subtask', exact: true }).click();
  await branch.getByRole('textbox', { name: `New subtask of ${parent.title}` }).fill('Synthetic typed child');
  await row.click({ button: 'right', position: { x: 80, y: 12 } });
  await page.getByRole('menuitem', { name: 'Edit', exact: true }).click();
  const editor = page.getByRole('group', { name: `Edit ${parent.title}` });
  await editor.getByRole('textbox', { name: 'Description' }).fill('Synthetic typed description');
  await page.getByRole('link', { name: /^Upcoming/ }).click();
  await expect(page).toHaveURL(/upcoming/);
  await expect.poll(async () => (await readTask(request, parent.id)).description).toBe('Synthetic typed description');
  await page.getByRole('link', { name: /^Inbox/ }).click();
  await expect(branch.getByText('Synthetic typed child', { exact: true })).toBeVisible();
});
