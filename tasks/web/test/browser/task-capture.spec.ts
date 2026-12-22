import { expect, test, type Page } from '@playwright/test';
import { createResource, readTask, seedTask, type WireTask } from './seed';
import { pick } from './kit';

test.use({ serviceWorkers: 'block', timezoneId: 'UTC', viewport: { width: 1440, height: 900 } });

const dialogNamed = (page: Page, name: string) => page.getByRole('dialog', { name, exact: true });
const nameIn = (page: Page, dialog: string) =>
  dialogNamed(page, dialog).getByRole('textbox', { name: 'Task name', exact: true });
/** The next task the page creates, as Tasks saved it. */
const created = (page: Page) =>
  page
    .waitForResponse((answer) => {
      const request = answer.request();
      return request.method() === 'POST' && new URL(answer.url()).pathname === '/api/tasks/v1/tasks' && answer.ok();
    })
    .then((answer) => answer.json() as Promise<WireTask>);

// feature: task.save-on-close
test("Escape saves a task's changes in one write, and the notice's Undo puts them back", async ({ page, request }) => {
  const task = await seedTask(request, { title: `Synthetic close ${crypto.randomUUID()}`, kind: 'task', priority: 3 });
  let writes = 0;
  page.on('request', (event) => {
    if (event.method() === 'PATCH') writes++;
  });
  await page.goto(`/?task=${task.id}#/inbox`);
  const dialog = dialogNamed(page, 'Task details');
  await nameIn(page, 'Task details').fill(`${task.title} changed`);
  await pick(dialog, 'Planning stage', 'Week');
  await expect(dialog.getByRole('button', { name: 'Discard changes', exact: true })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
  const notice = page.locator('.notice');
  await expect(notice).toContainText('Task saved');
  expect(await readTask(request, task.id)).toMatchObject({ title: `${task.title} changed`, stage: 'weekly' });
  expect(writes).toBe(1);
  await notice.getByRole('button', { name: 'Undo', exact: true }).click();
  await expect(notice).toContainText('Undone');
  const undone = await readTask(request, task.id);
  expect(undone.title).toBe(task.title);
  expect(undone.stage || 'none').toBe('none');
  expect(undone.priority).toBe(3);
});

test('a failed save on closing keeps the dialog however often Escape is pressed, until Discard changes', async ({
  page,
  request,
}) => {
  const task = await seedTask(request, { title: `Synthetic failed close ${crypto.randomUUID()}`, kind: 'task' });
  await page.goto(`/?task=${task.id}#/inbox`);
  const dialog = dialogNamed(page, 'Task details');
  const name = nameIn(page, 'Task details');
  await expect(name).toHaveValue(task.title);
  await page.route(`**/api/tasks/v1/tasks/${task.id}?**`, async (route) => {
    if (route.request().method() !== 'PATCH') return route.fallback();
    await route.fulfill({ status: 503, body: '' });
  });
  await name.fill('Synthetic unsaved name');
  for (let press = 0; press < 3; press++) {
    await page.keyboard.press('Escape');
    await expect(dialog.getByRole('alert')).toContainText('Could not confirm');
  }
  await expect(name).toHaveValue('Synthetic unsaved name');
  await dialog.getByRole('button', { name: 'Discard changes', exact: true }).click();
  await expect(dialog).toHaveCount(0);
  expect((await readTask(request, task.id)).title).toBe(task.title);
});

// feature: task.add-next
// feature: task.draft-kept
test('Enter adds one task after another, and a closed draft comes back until it is cancelled', async ({ page }) => {
  const run = crypto.randomUUID();
  await page.goto('/#/today');
  await page.getByRole('button', { name: 'Add task', exact: true }).first().click();
  const dialog = dialogNamed(page, 'Add task');
  const name = nameIn(page, 'Add task');
  for (const [index, title] of [`Synthetic first ${run}`, `Synthetic second ${run}`].entries()) {
    // Typed, not filled: the name keeps the focus from one task to the next.
    await expect(name).toBeFocused();
    const answer = created(page);
    await page.keyboard.type(title);
    await page.keyboard.press('Enter');
    const task = await answer;
    expect(task.title).toBe(title);
    expect(task.due_date).toBeTruthy();
    await expect(dialog.getByRole('status')).toHaveText(`${index + 1} added`);
    await expect(name).toHaveValue('');
  }
  await page.keyboard.type(`Synthetic draft ${run}`);
  await pick(dialog, 'Planning stage', 'Week');
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
  await expect(page.locator('.notice')).toContainText('Draft kept');
  await page.goto('/#/inbox');
  await page.getByRole('button', { name: 'Add task', exact: true }).first().click();
  await expect(name).toHaveValue(`Synthetic draft ${run}`);
  await dialog.getByRole('button', { name: 'Cancel', exact: true }).click();
  await page.getByRole('button', { name: 'Add task', exact: true }).first().click();
  await expect(name).toHaveValue('');
});

test('Add task fills in the page it is on, and its notice opens the task', async ({ page, request }) => {
  const run = crypto.randomUUID();
  const label = await createResource(request, 'labels', { title: `Synthetic label ${run}` });
  const project = await createResource(request, 'projects', { title: `Synthetic project ${run}` });
  const section = await createResource(request, 'sections', {
    title: `Synthetic section ${run}`,
    project_id: project.id,
  });
  const add = async (title: string) => {
    const answer = created(page);
    await nameIn(page, 'Add task').fill(title);
    await page.keyboard.press('ControlOrMeta+Enter');
    await expect(dialogNamed(page, 'Add task')).toHaveCount(0);
    return answer;
  };
  const addFromSidebar = async (title: string) => {
    await page.getByRole('button', { name: 'Add task Q', exact: true }).click();
    return add(title);
  };
  await page.goto(`/#/label/${label.id}`);
  expect((await addFromSidebar(`Synthetic labelled ${run}`)).label_ids).toEqual([label.id]);
  await expect(page.getByText(`Synthetic labelled ${run}`, { exact: true })).toBeVisible();

  await page.goto('/#/upcoming');
  await page.getByRole('button', { name: 'Next week', exact: true }).click();
  const upcoming = await addFromSidebar(`Synthetic upcoming ${run}`);
  const inAWeek = new Date(Date.now() + 7 * 86_400_000).toISOString().slice(0, 10);
  // The account's day may differ from UTC's by one.
  expect(Math.abs(Date.parse(upcoming.due_date ?? '') - Date.parse(inAWeek))).toBeLessThanOrEqual(86_400_000);
  await expect(page.getByText(`Synthetic upcoming ${run}`, { exact: true })).toBeVisible();

  // A section without tasks has its heading, so a task can go straight into it.
  await page.goto(`/#/project/${project.id}`);
  await page.getByRole('button', { name: `Add task to ${section.title}`, exact: true }).click();
  const sectioned = await add(`Synthetic sectioned ${run}`);
  expect(sectioned).toMatchObject({ project_id: project.id, section_id: section.id });
  const notice = page.locator('.notice');
  await expect(notice).toContainText(`Added to ${project.title} › ${section.title}`);
  await notice.getByRole('button', { name: 'Open', exact: true }).click();
  await expect(nameIn(page, 'Task details')).toHaveValue(`Synthetic sectioned ${run}`);
  await expect(notice).toHaveCount(0);
});
