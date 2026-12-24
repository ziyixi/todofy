import { expect, test, type CDPSession, type Page } from '@playwright/test';
import { stubPlanning, tasksToday, type SeedTask } from './planning-stub';
import { createResource } from './seed';

test.use({
  serviceWorkers: 'block',
  timezoneId: 'UTC',
  viewport: { width: 390, height: 844 },
  hasTouch: true,
  isMobile: true,
});

/** A finger down at (x, y), moved by `dy` in steps, then lifted. */
async function drag(touch: CDPSession, x: number, y: number, dy: number) {
  await touch.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }] });
  for (let step = 1; step <= 10; step++)
    await touch.send('Input.dispatchTouchEvent', {
      type: 'touchMove',
      touchPoints: [{ x, y: y + (dy * step) / 10 }],
    });
  await touch.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
}

// feature: phone.tab-bar
test('on a phone the tab bar reaches the daily pages and More opens every other page as a sheet', async ({ page }) => {
  await page.goto('/#/today');
  const tabs = page.getByRole('navigation', { name: 'Pages', exact: true });
  await expect(tabs).toBeVisible();
  await expect(page.getByRole('button', { name: 'Toggle navigation' })).toHaveCount(0);
  const bar = (await tabs.boundingBox())!;
  expect(bar.y + bar.height).toBe(844);
  expect(bar.width).toBe(390);
  await expect(tabs.getByRole('link', { name: 'Today', exact: true })).toHaveAttribute('aria-current', 'page');

  await tabs.getByRole('link', { name: 'Inbox', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Inbox', exact: true })).toBeVisible();
  await tabs.getByRole('link', { name: 'Upcoming', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Upcoming', exact: true })).toBeVisible();

  // The closed sheet is out of the page's reading order; More brings it up above the tab bar.
  const sheet = page.locator('.sidebar');
  await expect(sheet.getByRole('link', { name: 'Plan', exact: true })).toBeHidden();
  await tabs.getByRole('button', { name: 'More', exact: true }).click();
  await expect(sheet.getByRole('link', { name: 'Plan', exact: true })).toBeVisible();
  await expect.poll(async () => (await sheet.boundingBox())!.width).toBe(390);

  // The list of all apps opens under its button, inside the sheet.
  const apps = sheet.locator('.pc-switcher-button');
  await expect
    .poll(async () => {
      const b = (await sheet.boundingBox())!;
      return Math.round(b.y + b.height);
    })
    .toBe(bar.y);
  await apps.click();
  const button = (await apps.boundingBox())!;
  const list = (await sheet.locator('.pc-switcher-menu').boundingBox())!;
  expect(list.y).toBeGreaterThanOrEqual(button.y + button.height);
  expect(list.y + list.height).toBeLessThanOrEqual(bar.y);
  expect(list.x + list.width).toBeLessThanOrEqual(390);
  await apps.click();
  await sheet.getByRole('link', { name: 'Plan', exact: true }).click();
  await expect(page).toHaveURL(/#\/plan$/u);
  await expect(sheet.getByRole('link', { name: 'Plan', exact: true })).toBeHidden();
  await expect(tabs.getByRole('button', { name: 'More', exact: true })).toHaveAttribute('aria-current', 'page');
  // Plan adds no task from the floating button.
  await expect(page.locator('.phone-add')).toHaveCount(0);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
});

// feature: phone.quick-add-sheet
test('on a phone the add button opens quick add above the page, which adds tasks one after another', async ({
  page,
  request,
}) => {
  const run = crypto.randomUUID().slice(0, 8);
  await page.goto('/#/today');
  await page.getByRole('button', { name: 'Add task', exact: true }).click();
  const sheet = page.getByRole('dialog', { name: 'Add task', exact: true });
  await expect(sheet).toBeVisible();
  const box = (await sheet.boundingBox())!;
  expect(Math.round(box.y + box.height)).toBe(844);
  expect(box.width).toBe(390);
  const name = sheet.getByRole('textbox', { name: 'Task name', exact: true });
  await expect(name).toBeFocused();
  // Today's page dates the new task today.
  await expect(sheet.getByRole('button', { name: 'Date', exact: true })).toContainText('Today');

  await name.fill(`Synthetic phone first ${run}`);
  await name.press('Enter');
  await expect(sheet.getByRole('status')).toHaveText('1 added');
  await expect(name).toHaveValue('');
  await expect(name).toBeFocused();
  await name.fill(`Synthetic phone second ${run}`);
  await sheet.getByRole('button', { name: 'Add task', exact: true }).click();
  await expect(sheet.getByRole('status')).toHaveText('2 added');

  // More continues in task details with what was typed.
  await name.fill(`Synthetic phone details ${run}`);
  await sheet.getByRole('button', { name: 'More options', exact: true }).click();
  const details = page.getByRole('dialog', { name: 'Add task', exact: true });
  await expect(details.locator('.task-edit-body')).toBeVisible();
  await expect(details.getByRole('textbox', { name: /Task name/u })).toHaveValue(`Synthetic phone details ${run}`);
  await details.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(page.getByRole('dialog')).toHaveCount(0);

  // Tasks' today is the account's day (as Focus reports it), not the browser's UTC date.
  const focus = await request.get('/api/tasks/v1/focusDays?start_day=2026-01-05&end_day=2026-01-05');
  const today = String(((await focus.json()) as { today: string }).today);
  const found = await request.get(`/api/tasks/v1/tasks?view=search&query=${encodeURIComponent(run)}`);
  const titles = ((await found.json()) as { tasks: { title: string; due_date: string }[] }).tasks
    .map((task) => `${task.title} ${task.due_date}`)
    .sort();
  expect(titles).toEqual([`Synthetic phone first ${run} ${today}`, `Synthetic phone second ${run} ${today}`]);
  await expect(page.getByText(`Synthetic phone first ${run}`, { exact: true })).toBeVisible();
});

// feature: phone.details-sheet
test('on a phone task details rise as a full-height sheet that a pull on its header closes', async ({
  page,
  request,
}) => {
  const task = await createResource(request, 'tasks', { title: `Synthetic sheet ${crypto.randomUUID().slice(0, 8)}` });
  await page.goto('/#/inbox');
  await page.getByText(task.title, { exact: true }).click();
  const details = page.getByRole('dialog', { name: 'Task details', exact: true });
  await expect(details).toBeVisible();
  const box = (await details.boundingBox())!;
  expect(box.x).toBe(0);
  expect(box.width).toBe(390);
  expect(Math.round(box.y + box.height)).toBe(844);

  const touch = await page.context().newCDPSession(page);
  const header = (await details.locator('.dialog-header').boundingBox())!;
  // A short pull springs back.
  await drag(touch, header.x + 120, header.y + 12, 60);
  await expect(details).toBeVisible();
  await expect.poll(async () => Math.round((await details.boundingBox())!.y)).toBe(Math.round(box.y));
  await drag(touch, header.x + 120, header.y + 12, 180);
  await expect(page.getByRole('dialog')).toHaveCount(0);
});

// feature: phone.pull-refresh
test('on a phone a pull at the top of a list reads it again', async ({ page, request }) => {
  await page.goto('/#/inbox');
  await expect(page.getByRole('heading', { name: 'Inbox', exact: true })).toBeVisible();
  // Added elsewhere (another device) after the page read its list.
  const task = await createResource(request, 'tasks', { title: `Synthetic pulled ${crypto.randomUUID().slice(0, 8)}` });
  await expect(page.getByText(task.title, { exact: true })).toHaveCount(0);
  const touch = await page.context().newCDPSession(page);
  // Too short a pull does nothing.
  await drag(touch, 200, 260, 90);
  await page.waitForTimeout(300);
  await expect(page.getByText(task.title, { exact: true })).toHaveCount(0);
  await drag(touch, 200, 260, 260);
  await expect(page.getByText(task.title, { exact: true })).toBeVisible();
});

test("on a phone a row's grey line names its project, except on that project's page", async ({ page, request }) => {
  const run = crypto.randomUUID().slice(0, 8);
  const project = await createResource(request, 'projects', {
    title: `Synthetic kitchen and everything that belongs to it ${run}`,
    color: '#158fad',
  });
  const label = await createResource(request, 'labels', { title: `synthetic-phone-${run}`, color: '#246fe0' });
  const facts = { label_ids: [label.id], due_date: '2046-03-05' };
  await createResource(request, 'tasks', { ...facts, title: `Synthetic charts ${run}`, project_id: project.id });
  await createResource(request, 'tasks', { ...facts, title: `Synthetic errand ${run}` });
  const line = (title: string) => page.locator('.task-row', { hasText: title }).locator('.task-meta');
  await page.goto(`/#/label/${label.id}`);
  await expect(line(`Synthetic charts ${run}`).getByText(project.title)).toBeVisible();
  await expect(line(`Synthetic errand ${run}`).getByText('Inbox', { exact: true })).toBeVisible();
  // A long name is cut inside the line instead of widening the page.
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(390);
  await page.goto(`/#/project/${project.id}`);
  await expect(line(`Synthetic charts ${run}`)).toBeVisible();
  await expect(line(`Synthetic charts ${run}`).getByText(project.title)).toHaveCount(0);
  // A wide row names it beside itself, once.
  await page.setViewportSize({ width: 1100, height: 844 });
  await page.goto(`/#/label/${label.id}`);
  await expect(page.locator('.task-row').getByText(project.title)).toHaveCount(1);
  await expect(line(`Synthetic charts ${run}`).getByText(project.title)).toHaveCount(0);
});

// feature: phone.safe-area
test('the phone layout stays off on wider windows, and phone fields are large enough not to zoom', async ({ page }) => {
  await page.goto('/#/today');
  await page.getByRole('button', { name: 'Add task', exact: true }).click();
  const size = await page
    .getByRole('dialog', { name: 'Add task', exact: true })
    .getByRole('textbox', { name: 'Task name', exact: true })
    .evaluate((field) => getComputedStyle(field).fontSize);
  expect(Number.parseFloat(size)).toBeGreaterThanOrEqual(16);
  expect(await page.evaluate(() => getComputedStyle(document.querySelector('.app-shell')!).paddingTop)).toBe('0px');
  await page.keyboard.press('Escape');

  await page.setViewportSize({ width: 1024, height: 800 });
  await expect(page.getByRole('navigation', { name: 'Pages', exact: true })).toHaveCount(0);
  await expect(page.locator('.sidebar').getByRole('link', { name: 'Plan', exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Add task', exact: true }).first().click();
  // Wider windows add tasks in the details dialog.
  await expect(page.getByRole('dialog', { name: 'Add task', exact: true }).locator('.task-edit-body')).toBeVisible();
});

/** A committed task with a long name and two steps, both on today's Focus queue. */
async function seedLongOutcome(page: Page) {
  const step = (id: string, title: string): SeedTask => ({ id, title, kind: 'step', parent_id: 'onsite' });
  await stubPlanning(page, {
    tasks: [
      {
        id: 'onsite',
        title: 'Synthetic onsite loop for the infrastructure candidate',
        stage: 'committed',
        area: 'work',
      },
      step('questions', 'Synthetic questions'),
      step('panel', 'Synthetic panel'),
    ],
    queues: { [await tasksToday()]: ['questions', 'panel'] },
  });
}

test("on a phone Focus stays as wide as the screen under a long task's name", async ({ page }) => {
  await seedLongOutcome(page);
  await page.goto('/#/focus');
  const line = page.locator('.plus-focus-hero-lineage');
  await expect(line).toContainText('Synthetic onsite loop');
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(390);
  // The line ends in its card, cut with an ellipsis, and the tab bar is on the screen.
  const card = (await page.locator('.plus-focus-hero').boundingBox())!;
  const box = (await line.boundingBox())!;
  expect(box.x + box.width).toBeLessThan(card.x + card.width);
  expect(
    await line.locator('span').evaluate((text) => ({
      cut: text.scrollWidth > text.clientWidth,
      ends: getComputedStyle(text).textOverflow,
    })),
  ).toEqual({ cut: true, ends: 'ellipsis' });
  const bar = (await page.getByRole('navigation', { name: 'Pages', exact: true }).boundingBox())!;
  expect(bar.y + bar.height).toBe(844);
});

test('on a phone Plan and Focus open at their top, whatever was scrolled before', async ({ page }) => {
  await seedLongOutcome(page);
  await page.goto('/#/plan');
  await expect(page.getByRole('region', { name: 'Committed', exact: true })).toBeVisible();
  const scroll = async () => {
    await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
    await expect.poll(() => page.evaluate(() => window.scrollY)).toBeGreaterThan(0);
  };
  await scroll();
  const tabs = page.getByRole('navigation', { name: 'Pages', exact: true });
  await tabs.getByRole('link', { name: 'Focus', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Focus', exact: true })).toBeInViewport();
  expect(await page.evaluate(() => window.scrollY)).toBe(0);
  await scroll();
  await page.getByRole('button', { name: 'Adjust plan', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Plan', exact: true })).toBeInViewport();
  expect(await page.evaluate(() => window.scrollY)).toBe(0);
});
