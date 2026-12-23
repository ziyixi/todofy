import { expect, test, type Locator, type Page } from '@playwright/test';
import { readTask, seedTask } from './seed';

// feature: task.field.typed-time
test.use({ serviceWorkers: 'block', timezoneId: 'America/Los_Angeles' });

const KEEP = 'Make it Standalone and keep 15:00';
const picker = (page: Page) => page.getByRole('dialog', { name: 'Date picker', exact: true });
const rowOf = (page: Page, title: string) =>
  page.locator('.task-row').filter({ has: page.getByText(title, { exact: true }) });

/** Types a date with a time and applies it; the picker then says that the time is not kept. */
async function typeTime(date: Locator, reason = 'only a step or a Standalone action has a time') {
  await date.getByRole('textbox', { name: 'Schedule', exact: true }).fill('2046-05-06 at 3pm');
  await date.getByRole('button', { name: 'Apply', exact: true }).click();
  await expect(date.getByRole('status').filter({ hasText: 'is not kept' })).toHaveText(`15:00 is not kept: ${reason}.`);
}

test("a row's date menu keeps a typed time by making the task Standalone, in one write with one Undo", async ({
  page,
  request,
}) => {
  const task = await seedTask(request, { title: `Synthetic timed row ${crypto.randomUUID()}` });
  await page.goto('/#/inbox');
  const more = async () => {
    await rowOf(page, task.title).click({ button: 'right' });
    await page.getByRole('menuitem', { name: 'More dates…', exact: true }).click();
  };
  await more();
  await typeTime(picker(page));
  await picker(page).getByRole('button', { name: KEEP, exact: true }).click();
  await expect(picker(page)).toHaveCount(0);
  await expect(rowOf(page, task.title)).toContainText('15:00');
  expect(await readTask(request, task.id)).toMatchObject({ due_date: '2046-05-06', planning_flags: ['task'] });
  // A Standalone task takes the next typed time without a question.
  await more();
  await picker(page).getByRole('textbox', { name: 'Schedule', exact: true }).fill('2046-05-07 at 4pm');
  await picker(page).getByRole('button', { name: 'Apply', exact: true }).click();
  await expect(rowOf(page, task.title)).toContainText('16:00');
  await page.locator('.notice').getByRole('button', { name: 'Undo', exact: true }).click();
  await expect(rowOf(page, task.title)).toContainText('15:00');
});

test('task details explain a typed time and keep it once the task is Standalone', async ({ page, request }) => {
  const task = await seedTask(request, { title: `Synthetic timed details ${crypto.randomUUID()}` });
  await page.goto(`/?task=${task.id}`);
  const details = page.getByRole('dialog', { name: 'Task details', exact: true });
  const date = details.getByRole('button', { name: 'Date', exact: true });
  await date.click();
  await typeTime(picker(page));
  // The date is in the form already, so there is nothing else to choose.
  await expect(picker(page).getByRole('button', { name: 'Use the date only', exact: true })).toHaveCount(0);
  await picker(page).getByRole('button', { name: KEEP, exact: true }).click();
  await expect(picker(page).getByRole('status').filter({ hasText: 'is not kept' })).toHaveCount(0);
  await page.keyboard.press('Escape');
  await expect(date).toContainText('15:00');
  await details.getByRole('button', { name: 'Save changes', exact: true }).click();
  await expect(details).toHaveCount(0);
  const saved = await readTask(request, task.id);
  expect(saved).toMatchObject({ due_date: '2046-05-06', planning_flags: ['task'] });
  expect(saved.due_datetime).toBeTruthy();
});

test('quick edit keeps a typed time with its save', async ({ page, request }) => {
  const task = await seedTask(request, { title: `Synthetic timed edit ${crypto.randomUUID()}` });
  await page.goto('/#/inbox');
  await rowOf(page, task.title).click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'Edit', exact: true }).click();
  const editor = page.getByRole('group', { name: `Edit ${task.title}` });
  await editor.getByRole('button', { name: 'Date', exact: true }).click();
  await typeTime(picker(page));
  await picker(page).getByRole('button', { name: KEEP, exact: true }).click();
  await expect(picker(page)).toHaveCount(0);
  await expect(editor.getByRole('button', { name: 'Date', exact: true })).toContainText('15:00');
  await editor.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(rowOf(page, task.title)).toContainText('15:00');
  expect((await readTask(request, task.id)).planning_flags).toEqual(['task']);
});

test('several tasks take the typed date only after saying that the time is not kept', async ({ page, request }) => {
  const task = await seedTask(request, { title: `Synthetic timed selection ${crypto.randomUUID()}` });
  await page.goto('/#/inbox');
  await page.getByRole('button', { name: 'Select tasks', exact: true }).click();
  await page.getByText(task.title, { exact: true }).click();
  const bar = page.getByRole('toolbar', { name: 'Selected tasks', exact: true });
  await bar.getByRole('button', { name: 'Date', exact: true }).click();
  await typeTime(picker(page), 'several tasks share only the date');
  await expect(picker(page).getByRole('button', { name: KEEP, exact: true })).toHaveCount(0);
  await picker(page).getByRole('button', { name: 'Use the date only', exact: true }).click();
  await expect(picker(page)).toHaveCount(0);
  await expect.poll(async () => (await readTask(request, task.id)).due_date).toBe('2046-05-06');
  expect((await readTask(request, task.id)).due_datetime || '').toBe('');
});

test('a date that is typed and not applied goes with the save, and one that cannot be read stays with its reason', async ({
  page,
  request,
}) => {
  const title = `Synthetic typed date ${crypto.randomUUID()}`;
  await page.goto('/#/inbox');
  await page.getByRole('button', { name: 'Add task', exact: true }).first().click();
  const form = page.getByRole('dialog', { name: 'Add task', exact: true });
  await form.getByRole('textbox', { name: 'Task name', exact: true }).fill(title);
  await form.getByRole('button', { name: 'Date', exact: true }).click();
  const text = picker(page).getByRole('textbox', { name: 'Schedule', exact: true });
  await text.fill('2046-05-07');
  await text.press('Enter');
  await expect(picker(page).getByRole('status')).toHaveText('Next: 2046-05-07');
  await text.fill('feb 30');
  await expect(picker(page).getByRole('status')).toHaveCount(0);
  await form.getByRole('button', { name: 'Add task', exact: true }).click();
  // The reason is in the panel, under the text, and nothing is added.
  await expect(picker(page).getByRole('alert')).toContainText('Enter a complete supported date');
  await expect(form.locator('.error-message')).toHaveCount(0);
  await expect(text).toHaveValue('feb 30');
  await text.fill('2046-05-08');
  await form.getByRole('button', { name: 'Add task', exact: true }).click();
  await expect(form).toHaveCount(0);
  await expect(rowOf(page, title)).toContainText('2046');
  const id = (await rowOf(page, title).getAttribute('data-task-id'))!;
  expect((await readTask(request, id)).due_date).toBe('2046-05-08');

  // A click outside the panel applies it too; Escape gives it up.
  await rowOf(page, title).locator('.task-open').click();
  const details = page.getByRole('dialog', { name: 'Task details', exact: true });
  await details.getByRole('button', { name: 'Deadline', exact: true }).click();
  const deadline = page.getByRole('dialog', { name: 'Deadline picker', exact: true });
  await deadline.getByRole('textbox', { name: 'Deadline text', exact: true }).fill('2046-06-01');
  await details.getByRole('textbox', { name: 'Task name', exact: true }).click();
  await expect(deadline).toHaveCount(0);
  await expect(details.getByRole('button', { name: 'Deadline', exact: true })).toContainText('Jun 1');
  await details.getByRole('button', { name: 'Date', exact: true }).click();
  await text.fill('2046-05-20');
  await text.press('Escape');
  await expect(picker(page)).toHaveCount(0);
  await expect(details.getByRole('button', { name: 'Date', exact: true })).toContainText('May 8');
  await details.getByRole('button', { name: 'Save changes', exact: true }).click();
  await expect(details).toHaveCount(0);
  expect(await readTask(request, id)).toMatchObject({ due_date: '2046-05-08', deadline: '2046-06-01' });
});

test('a repeating date keeps its date in view, however long the rule is', async ({ page, request }) => {
  const task = await seedTask(request, {
    title: `Synthetic long rule ${crypto.randomUUID()}`,
    due_date: '2046-05-31',
    recurrence: 'RRULE:FREQ=MONTHLY;INTERVAL=1;BYMONTHDAY=31,-1;BYSETPOS=1',
  });
  await page.goto(`/?task=${task.id}`);
  const date = page.getByRole('dialog', { name: 'Task details' }).getByRole('button', { name: 'Date', exact: true });
  await expect(date.locator('.property-repeat')).toBeVisible();
  const value = date.locator('.property-value');
  await expect(value).toContainText('May 31');
  expect(await value.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true);
});

test.describe('on a phone', () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
  test('quick add keeps a typed time and hands it on to the details', async ({ page }) => {
    const title = `Synthetic timed capture ${crypto.randomUUID()}`;
    await page.goto('/#/inbox');
    await page.getByRole('button', { name: 'Add task', exact: true }).click();
    const sheet = page.getByRole('dialog', { name: 'Add task', exact: true });
    await sheet.getByRole('textbox', { name: 'Task name', exact: true }).fill(title);
    await sheet.getByRole('button', { name: 'Date', exact: true }).click();
    await typeTime(picker(page));
    await picker(page).getByRole('button', { name: KEEP, exact: true }).click();
    await expect(sheet.getByRole('button', { name: 'Date', exact: true })).toContainText('15:00');
    await sheet.getByRole('button', { name: 'More options', exact: true }).click();
    await expect(sheet.locator('.task-edit-body')).toBeVisible();
    await expect(sheet.getByRole('button', { name: 'Standalone', exact: true, pressed: true })).toBeVisible();
    await sheet.getByRole('button', { name: 'Add task', exact: true }).click();
    await expect(rowOf(page, title)).toContainText('15:00');
  });

  test('quick add takes a typed date with Add, from panels that open over the page', async ({ page, request }) => {
    const title = `Synthetic typed capture ${crypto.randomUUID()}`;
    await page.goto('/#/inbox');
    await page.getByRole('button', { name: 'Add task', exact: true }).click();
    const sheet = page.getByRole('dialog', { name: 'Add task', exact: true });
    await sheet.getByRole('textbox', { name: 'Task name', exact: true }).fill(title);
    await sheet.getByRole('combobox', { name: 'Priority' }).click();
    await expect(page.getByRole('option', { name: /Priority 4/ })).toBeInViewport({ ratio: 1 });
    await page.getByRole('option', { name: /Priority 1/ }).click();
    await sheet.getByRole('button', { name: 'Date', exact: true }).click();
    await expect.poll(async () => (await picker(page).boundingBox())?.height).toBeGreaterThan(400);
    await expect(picker(page).getByRole('button', { name: /^This weekend/ })).toBeInViewport({ ratio: 1 });
    await picker(page).getByRole('textbox', { name: 'Schedule', exact: true }).fill('2046-05-08');
    await sheet.getByRole('button', { name: 'Add task', exact: true }).click();
    await expect(sheet.getByRole('status').filter({ hasText: '1 added' })).toBeVisible();
    const id = (await rowOf(page, title).getAttribute('data-task-id'))!;
    expect(await readTask(request, id)).toMatchObject({ due_date: '2046-05-08', priority: 1 });
  });
});
