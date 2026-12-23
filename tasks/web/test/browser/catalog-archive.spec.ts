import { expect, test, type Page } from '@playwright/test';
import { createResource, jsonBody, readTask, type WireTaskList } from './seed';

const link = (page: Page, title: string) => page.locator('.sidebar').getByRole('link', { name: title, exact: true });

async function archive(page: Page, title: string) {
  await link(page, title).click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'Archive', exact: true }).click();
}

test('archiving a project says what goes with it, lists it with its subproject, and Undo brings both back', async ({
  page,
  request,
}) => {
  const suffix = crypto.randomUUID();
  const parent = await createResource(request, 'projects', { title: `Synthetic trips ${suffix}` });
  const child = await createResource(request, 'projects', {
    title: `Synthetic island ${suffix}`,
    parent_id: parent.id,
  });
  const task = await createResource(request, 'tasks', { title: `Synthetic ferry ${suffix}`, project_id: child.id });
  await page.goto('/#/inbox');
  await archive(page, parent.title);
  const notice = page.locator('.notice');
  await expect(notice).toContainText(`${parent.title} and 1 subproject archived`);
  await expect(link(page, parent.title)).toHaveCount(0);
  await expect(link(page, child.title)).toHaveCount(0);
  await page.getByRole('button', { name: 'Archived projects', exact: true }).last().click();
  await expect(link(page, child.title)).toBeVisible();
  // It stands under its parent, and what takes it out of sight is the parent's archive, not one of its own.
  await expect(
    page.locator('.sidebar-branch .sidebar-branch').getByRole('link', { name: child.title, exact: true }),
  ).toBeVisible();
  await link(page, child.title).click({ button: 'right' });
  await expect(page.getByRole('menuitem', { name: 'Edit', exact: true })).toBeVisible();
  await expect(page.getByRole('menuitem', { name: 'Archive', exact: true })).toHaveCount(0);
  await page.keyboard.press('Escape');
  await notice.getByRole('button', { name: 'Undo', exact: true }).click();
  await expect(notice).toContainText('Undone');
  await page.getByRole('button', { name: 'Show active projects', exact: true }).click();
  await expect(link(page, parent.title)).toBeVisible();
  await expect(link(page, child.title)).toBeVisible();
  const found = await jsonBody<WireTaskList>(
    await request.get(`/api/tasks/v1/tasks?view=search&query=${encodeURIComponent(task.title)}`),
  );
  expect(found.tasks.map((item) => item.id)).toEqual([task.id]);
});

test('an archived project offers Unarchive instead of adding to it', async ({ page, request }) => {
  const suffix = crypto.randomUUID();
  const parent = await createResource(request, 'projects', { title: `Synthetic past ${suffix}`, archived: true });
  const child = await createResource(request, 'projects', { title: `Synthetic notes ${suffix}`, parent_id: parent.id });
  const section = await createResource(request, 'sections', { title: 'Synthetic drawer', project_id: child.id });
  await page.goto(`/#/project/${child.id}`);
  const main = page.locator('.main-content');
  await expect(main.locator('.view-subtitle')).toHaveText(`Archived with ${parent.title}`);
  await expect(main.getByRole('heading', { name: section.title })).toBeVisible();
  await expect(main.getByRole('button', { name: 'Add task', exact: true })).toHaveCount(0);
  await expect(main.getByRole('button', { name: 'Section', exact: true })).toHaveCount(0);
  await expect(main.getByRole('button', { name: `Add task to ${section.title}`, exact: true })).toHaveCount(0);
  // Q still adds a task: to Inbox, which takes it.
  await page.keyboard.press('q');
  const dialog = page.getByRole('dialog', { name: 'Add task', exact: true });
  await expect(dialog.getByRole('combobox', { name: 'Project', exact: true })).toHaveText('Inbox');
  await page.keyboard.press('Escape');
  await main.getByRole('button', { name: `Unarchive ${parent.title}`, exact: true }).click();
  await expect(page.locator('.notice')).toContainText(`${parent.title} and 1 subproject unarchived`);
  await main.getByRole('button', { name: `Add task to ${section.title}`, exact: true }).click();
  await dialog.getByRole('textbox', { name: 'Task name', exact: true }).fill(`Synthetic note ${suffix}`);
  await dialog.getByRole('button', { name: 'Add task', exact: true }).click();
  const added = main.locator('.task-row').filter({ hasText: `Synthetic note ${suffix}` });
  await expect(added).toBeVisible();
  const id = await added.getAttribute('data-task-id');
  expect(await readTask(request, id!)).toMatchObject({ project_id: child.id, section_id: section.id });
});

test.describe('on a phone', () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });

  test('archiving from the More sheet shows its notice over the sheet, with Undo in reach', async ({
    page,
    request,
  }) => {
    const project = await createResource(request, 'projects', { title: `Synthetic pocket ${crypto.randomUUID()}` });
    await page.goto('/#/inbox');
    await page.getByRole('navigation', { name: 'Pages', exact: true }).getByRole('button', { name: 'More' }).click();
    await archive(page, project.title);
    await expect(page.locator('.notice')).toContainText(`${project.title} archived`);
    // A tap reaches what is drawn on top: with the sheet over it, Undo would never be clicked.
    await page.locator('.notice').getByRole('button', { name: 'Undo', exact: true }).tap();
    await expect(link(page, project.title)).toBeVisible();
  });
});
