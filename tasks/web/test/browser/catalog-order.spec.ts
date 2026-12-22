import { expect, test, type Locator, type Page } from '@playwright/test';
import { createResource, jsonBody, type WireCatalog } from './seed';

/** Drags a project's link or a section's heading to the half of a sibling that puts it before or after. */
async function place(page: Page, handle: Locator, sibling: Locator, half: 'before' | 'after') {
  await handle.evaluate((element) => element.scrollIntoView({ block: 'center' }));
  await handle.hover();
  const start = (await handle.boundingBox())!;
  const x = start.x + start.width / 3;
  await page.mouse.move(x, start.y + start.height / 2);
  await page.mouse.down();
  await page.mouse.move(x + 8, start.y + start.height / 2, { steps: 3 });
  await expect(page.locator('.task-drag-preview')).toBeVisible();
  const zone = sibling.locator(`:scope > .task-drop-zone.drop-${half}`);
  const target = (await zone.boundingBox())!;
  await page.mouse.move(target.x + target.width / 3, target.y + target.height / 2, { steps: 8 });
  await expect(zone).toHaveClass(/is-over/);
  await page.mouse.up();
  await expect(page.locator('.task-drag-preview')).toHaveCount(0);
}

test('a project dragged in the sidebar keeps its new place among its siblings, with Undo', async ({
  page,
  request,
}) => {
  const suffix = crypto.randomUUID();
  const parent = await createResource(request, 'projects', { title: `Synthetic home ${suffix}` });
  const titles = ['Attic', 'Kitchen', 'Garden'].map((name) => `${name} ${suffix}`);
  for (const title of titles) await createResource(request, 'projects', { title, parent_id: parent.id });
  const [attic, kitchen, garden] = titles as [string, string, string];
  const order = async () => {
    const catalog = await jsonBody<WireCatalog>(await request.get('/api/tasks/v1/catalog'));
    return (catalog.projects ?? []).filter((item) => item.title.endsWith(suffix)).map((item) => item.title);
  };
  const children = async () => (await order()).filter((title) => title !== parent.title);
  // A new project goes last.
  expect(await children()).toEqual([attic, kitchen, garden]);
  await page.goto(`/#/project/${parent.id}`);
  const link = (title: string) => page.locator('.sidebar').getByRole('link', { name: title, exact: true });
  const branch = (title: string) =>
    page
      .locator('.sidebar-branch .sidebar-branch')
      .filter({ has: page.getByRole('link', { name: title, exact: true }) });
  await place(page, link(garden), branch(attic), 'before');
  await expect.poll(children).toEqual([garden, attic, kitchen]);
  await expect(page.locator('.notice')).toContainText('Project moved');
  // The drag opened nothing; a click on the link still does.
  await expect(page).toHaveURL(new RegExp(parent.id));
  await page.getByRole('button', { name: 'Undo', exact: true }).click();
  await expect.poll(children).toEqual([attic, kitchen, garden]);
  await place(page, link(attic), branch(kitchen), 'after');
  await expect.poll(children).toEqual([kitchen, attic, garden]);
  await link(attic).click();
  await expect(page.getByRole('heading', { name: attic, exact: true })).toBeVisible();

  // Space picks the link up for the arrow keys; Escape puts it back. Enter opens the project.
  await link(kitchen).focus();
  await page.keyboard.press('Space');
  await expect(page.locator('.task-drag-preview')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.locator('.task-drag-preview')).toHaveCount(0);
  await expect(link(kitchen)).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(page.getByRole('heading', { name: kitchen, exact: true })).toBeVisible();
  expect(await children()).toEqual([kitchen, attic, garden]);
});

test('a section dragged by its heading keeps its new place in the project, with Undo', async ({ page, request }) => {
  const suffix = crypto.randomUUID();
  const project = await createResource(request, 'projects', { title: `Synthetic sections ${suffix}` });
  const titles = ['Now', 'Soon', 'Later'];
  for (const title of titles) {
    const section = await createResource(request, 'sections', { title, project_id: project.id });
    await createResource(request, 'tasks', {
      title: `Synthetic ${title}`,
      project_id: project.id,
      section_id: section.id,
    });
  }
  await page.goto(`/#/project/${project.id}`);
  const heading = (title: string) => page.getByRole('heading', { name: new RegExp(`^${title}\\s*1$`) });
  const group = (title: string) => page.locator('.section-group').filter({ has: heading(title) });
  const shown = () =>
    page
      .locator('.section-group h2')
      .evaluateAll((items) => items.map((item) => item.firstChild?.textContent?.trim() ?? ''));
  await expect.poll(shown).toEqual(titles);
  await place(page, heading('Later'), group('Now'), 'before');
  await expect.poll(shown).toEqual(['Later', 'Now', 'Soon']);
  await expect(page.locator('.notice')).toContainText('Section moved');
  await page.reload();
  await expect.poll(shown).toEqual(['Later', 'Now', 'Soon']);
  await place(page, heading('Later'), group('Soon'), 'after');
  await expect.poll(shown).toEqual(titles);
  await page.getByRole('button', { name: 'Undo', exact: true }).click();
  await expect.poll(shown).toEqual(['Later', 'Now', 'Soon']);
});
