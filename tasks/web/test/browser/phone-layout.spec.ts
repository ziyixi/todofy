import { expect, test, type CDPSession } from '@playwright/test';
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

  // The Worker dates a task in the catalogue's time zone, which is not UTC's date for part of each day.
  const catalog = (await (await request.get('/api/tasks/v1/catalog')).json()) as { time_zone?: string };
  const today = new Intl.DateTimeFormat('en-CA', { timeZone: catalog.time_zone || 'UTC' }).format(new Date());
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
