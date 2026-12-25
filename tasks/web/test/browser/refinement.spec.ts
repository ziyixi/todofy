import { expect, test, type APIRequestContext, type Page } from '@playwright/test';
import { choose, expectTime, fillTime, kitSelect, pick, selectValue, timeField } from './kit';
import { seedTask, jsonBody } from './seed';

test.use({ serviceWorkers: 'block', timezoneId: 'America/Los_Angeles' });

test.afterEach(async ({ page }) => {
  // Route projections use the request fixture; finish them before that fixture is disposed.
  await page.unrouteAll({ behavior: 'wait' });
});

interface SavedTask {
  id: string;
  title: string;
  etag: string;
  kind?: string;
  effort?: string;
  parent_id?: string;
  due_date?: string;
  due_datetime?: string;
  due_timezone?: string;
  deadline?: string;
  recurrence?: string;
  duration_minutes?: number;
  stage?: string;
  area?: string;
  lead_days?: number;
  planning_flags?: string[];
}
async function createTask(
  request: APIRequestContext,
  title: string,
  fields: Record<string, unknown> = {},
): Promise<SavedTask> {
  return seedTask<SavedTask>(request, { title, ...fields });
}
async function savedTask(request: APIRequestContext, id: string): Promise<SavedTask> {
  const response = await request.get(`/api/tasks/v1/tasks/${id}`);
  expect(response.status(), await response.text()).toBe(200);
  return jsonBody<SavedTask>(response);
}

async function openTask(page: Page, id: string, kind = 'task') {
  await page.goto(`/?task=${id}#/inbox`);
  const dialog = page.getByRole('dialog', {
    name: kind === 'step' ? 'Step details' : 'Task details',
    exact: true,
  });
  await expect(dialog).toBeVisible();
  // Wait for the loaded editor; Stage itself stays off while the task is Quick.
  if (kind !== 'step')
    await expect(
      dialog.getByRole('group', { name: 'Execution', exact: true }).getByRole('button').first(),
    ).toBeEnabled();
  return dialog;
}

test('parent editors keep subtasks and executable steps separate and can delete either inline', async ({
  page,
  request,
}) => {
  const parent = await createTask(request, `Synthetic grouped outcome ${crypto.randomUUID()}`);
  const dialog = await openTask(page, parent.id);
  const subtaskTitle = 'Synthetic child outcome';
  const stepTitle = 'Synthetic small executable step';
  const subtasks = dialog.getByRole('region', {
    name: 'Subtasks',
    exact: true,
  });
  const steps = dialog.getByRole('region', { name: 'Steps', exact: true });
  const addSubtask = subtasks.getByRole('button', {
    name: 'Add subtask',
    exact: true,
  });
  await expect(dialog.getByRole('textbox', { name: /^New (step|subtask)$/ })).toHaveCount(0);
  expect((await steps.boundingBox())!.y).toBeLessThan((await subtasks.boundingBox())!.y);
  await addSubtask.click();
  const subtaskName = subtasks.getByRole('textbox', {
    name: 'New subtask',
    exact: true,
  });
  await expect(subtaskName).toBeFocused();
  await addSubtask.click();
  await expect(subtaskName).toBeFocused();
  await subtaskName.fill(subtaskTitle);
  await subtaskName.press('Enter');
  await expect(subtasks.getByRole('button', { name: subtaskTitle, exact: true })).toBeVisible();
  await expect(subtaskName).toBeFocused();
  await subtaskName.press('Escape');
  await expect(subtaskName).toHaveCount(0);
  await expect(addSubtask).toBeFocused();
  await expect(dialog).toBeVisible();
  await steps.getByRole('button', { name: 'Add step', exact: true }).click();
  await expect(steps.getByRole('textbox', { name: 'New step', exact: true })).toBeFocused();
  await pick(dialog, 'Step estimate', '45m');
  await dialog.getByRole('textbox', { name: 'New step', exact: true }).fill(stepTitle);
  await dialog.getByRole('textbox', { name: 'New step', exact: true }).press('Enter');
  await expect(steps.getByRole('button', { name: stepTitle, exact: true })).toBeVisible();
  await expect(steps.getByRole('textbox', { name: 'New step', exact: true })).toBeFocused();
  await expect(steps).toContainText('45m');
  const list = await request.get(`/api/tasks/v1/tasks?parent_id=${parent.id}&include_completed=true`);
  const { tasks } = (await list.json()) as { tasks: SavedTask[] };
  const child = tasks.find((task) => task.title === subtaskTitle)!;
  const step = tasks.find((task) => task.title === stepTitle)!;
  expect(child.kind).toBe('task');
  expect(child.duration_minutes || 0).toBe(0);
  expect(step.kind).toBe('step');
  expect(step.duration_minutes).toBe(45);
  await page.reload();
  await expect(subtasks.getByRole('button', { name: subtaskTitle, exact: true })).toBeVisible();
  await expect(steps.getByRole('button', { name: stepTitle, exact: true })).toBeVisible();
  await subtasks
    .getByRole('button', {
      name: `Delete subtask ${subtaskTitle}`,
      exact: true,
    })
    .click();
  await subtasks.getByRole('alert').getByRole('button', { name: 'Delete subtask', exact: true }).click();
  await expect(subtasks.getByRole('button', { name: subtaskTitle, exact: true })).toHaveCount(0);
  expect((await request.get(`/api/tasks/v1/tasks/${child.id}`)).status()).toBe(404);
  expect((await savedTask(request, step.id)).parent_id).toBe(parent.id);
  await steps.getByRole('button', { name: `Delete step ${stepTitle}`, exact: true }).click();
  await steps.getByRole('alert').getByRole('button', { name: 'Delete step', exact: true }).click();
  await expect(steps.getByRole('button', { name: stepTitle, exact: true })).toHaveCount(0);
  expect((await request.get(`/api/tasks/v1/tasks/${step.id}`)).status()).toBe(404);
  expect((await savedTask(request, parent.id)).title).toBe(parent.title);
  await page.reload();
  await expect(subtasks.locator('h3 > span')).toHaveText('None');
  await expect(steps.locator('h3 > span')).toHaveText('None');
  await expect(subtasks.getByRole('button', { name: subtaskTitle, exact: true })).toHaveCount(0);
  await expect(steps.getByRole('button', { name: stepTitle, exact: true })).toHaveCount(0);
});

test('ordinary task planning, effort and deadline lead are visible and survive saving and reopening', async ({
  page,
  request,
}) => {
  const task = await createTask(request, `Synthetic visible planning ${crypto.randomUUID()}`, {
    deadline: '2030-02-28',
  });
  const dialog = await openTask(page, task.id);
  await expect(dialog.getByText('More details', { exact: true })).toHaveCount(0);
  await pick(dialog, 'Planning stage', 'Committed');
  await pick(dialog, 'Task context', 'Work');
  await dialog.getByRole('group', { name: 'Execution', exact: true }).getByText('Standalone', { exact: true }).click();
  await pick(dialog, 'Effort', 'Deep work');
  await dialog.getByRole('spinbutton', { name: 'Start ahead amount', exact: true }).fill('2');
  await pick(dialog, 'Start ahead unit', 'weeks');
  await expect(dialog.getByRole('checkbox', { name: 'Blocked', exact: true })).toHaveCount(0);
  await dialog.getByRole('button', { name: 'Save changes', exact: true }).click();
  await expect(dialog).not.toBeVisible();
  // Content and planning are one write of the task in D1.
  const saved = await savedTask(request, task.id);
  expect(saved).toMatchObject({
    effort: 'deep',
    deadline: '2030-02-28',
    stage: 'committed',
    area: 'work',
    lead_days: 14,
    planning_flags: ['task'],
    etag: '2',
  });
  // Closing the editor removes its task link, so reopen the task from a fresh page.
  await openTask(page, task.id);
  await expect(selectValue(dialog, 'Planning stage')).toHaveText('Committed');
  await expect(selectValue(dialog, 'Task context')).toHaveText('Work');
  await expect(dialog.getByRole('button', { name: 'Standalone', exact: true, pressed: true })).toBeVisible();
  await expect(selectValue(dialog, 'Effort')).toHaveText('Deep work');
  await expect(dialog.getByRole('spinbutton', { name: 'Start ahead amount', exact: true })).toHaveValue('2');
  await expect(selectValue(dialog, 'Start ahead unit')).toHaveText('weeks');
});

test('Execution changes Quick to Standalone to Steps, preserving existing status flags with no manual Routine switch', async ({
  page,
  request,
}) => {
  const task = await createTask(request, `Synthetic execution modes ${crypto.randomUUID()}`, {
    due_date: '2030-01-02',
    duration_minutes: 45,
    planning_flags: ['active', 'waiting', 'onhold'],
  });
  const dialog = await openTask(page, task.id);
  const execution = dialog.getByRole('group', {
    name: 'Execution',
    exact: true,
  });
  const date = dialog.getByRole('button', { name: 'Date', exact: true });
  // The estimate is picked from a list (fixtures/ui.json estimate), never typed.
  const estimate = kitSelect(dialog, 'Estimate');
  // The date panel's time row: the shared times and Other.
  const timeOptions = dialog.getByRole('group', {
    name: 'Preset times',
    exact: true,
  });
  const save = dialog.getByRole('button', {
    name: 'Save changes',
    exact: true,
  });
  const checkedMode = async (name: string) => {
    await expect(execution.getByRole('button')).toHaveCount(3);
    await expect(execution.getByRole('button', { pressed: true })).toHaveCount(1);
    await expect(execution.getByRole('button', { name, exact: true, pressed: true })).toBeVisible();
    await expect(dialog.getByRole('switch', { name: 'Routine', exact: true })).toHaveCount(0);
  };
  await checkedMode('Steps');
  await expect(estimate).toHaveCount(0);
  await date.click();
  await expect(timeOptions).toHaveCount(0);
  await dialog.locator('.schedule-popup').press('Escape');

  await execution.getByText('Quick', { exact: true }).click();
  await checkedMode('Quick');
  // Scheduling controls follow the draft immediately, before any save.
  await expect(estimate).toBeVisible();
  await expect(selectValue(dialog, 'Estimate')).toHaveText('45m');
  await date.click();
  await expect(timeOptions).toBeVisible();
  await timeOptions.getByRole('button', { name: 'Other', exact: true }).click();
  await fillTime(dialog, '14:15');
  await dialog.locator('.schedule-popup').press('Escape');
  await save.click();
  await expect(dialog).not.toBeVisible();
  const quick = await savedTask(request, task.id);
  expect(quick.planning_flags).toEqual(['quick', 'waiting', 'active', 'onhold', 'task']);
  expect(quick.duration_minutes).toBe(45);
  expect(quick.due_datetime).toBeTruthy();
  await openTask(page, task.id);
  await checkedMode('Quick');
  await expect(estimate).toBeVisible();
  await expect(selectValue(dialog, 'Estimate')).toHaveText('45m');

  await execution.getByText('Standalone', { exact: true }).click();
  await checkedMode('Standalone');
  await expect(estimate).toBeVisible();
  await expect(selectValue(dialog, 'Estimate')).toHaveText('45m');
  await date.click();
  await expect(timeOptions).toBeVisible();
  await dialog.locator('.schedule-popup').press('Escape');
  await save.click();
  await expect(dialog).not.toBeVisible();
  expect((await savedTask(request, task.id)).planning_flags).toEqual(['waiting', 'active', 'onhold', 'task']);

  await openTask(page, task.id);
  await execution.getByText('Steps', { exact: true }).click();
  await checkedMode('Steps');
  await expect(estimate).toHaveCount(0);
  await date.click();
  await expect(timeOptions).toHaveCount(0);
  await expect(timeField(dialog)).toHaveCount(0);
  await dialog.locator('.schedule-popup').press('Escape');
  await save.click();
  await expect(dialog).not.toBeVisible();
  const steps = await savedTask(request, task.id);
  expect(steps.planning_flags).toEqual(['waiting', 'active', 'onhold']);
  expect(steps.duration_minutes).toBe(45);
  expect(steps.due_datetime).toBe(quick.due_datetime);
  await openTask(page, task.id);
  await checkedMode('Steps');
  await expect(estimate).toHaveCount(0);
});

test('repeat controls save calendar rules while only steps expose a clock time', async ({ page, request }) => {
  await page.setViewportSize({ width: 1080, height: 900 });
  const task = await createTask(request, `Synthetic calendar recurrence ${crypto.randomUUID()}`, {
    due_date: '2030-01-02',
  });
  const dialog = await openTask(page, task.id);
  const date = dialog.getByRole('button', { name: 'Date', exact: true });
  await date.click();
  await expect(timeField(dialog)).toHaveCount(0);
  await expect(dialog.getByRole('group', { name: 'Preset times', exact: true })).toHaveCount(0);
  // Repeat is open under the month, as on the Mac; the date field shows the rule after the date.
  const repeatRule = date.locator('.property-repeat');
  await expect(selectValue(dialog, 'Repeat')).toHaveText('Does not repeat');
  await expect(repeatRule).toHaveCount(0);
  await pick(dialog, 'Repeat', 'Weekly');
  const completionAnchor = dialog.getByRole('switch', {
    name: 'Count from completion',
    exact: true,
  });
  await expect(completionAnchor).toBeVisible();
  const day = (name: string) => dialog.getByRole('group', { name: 'On', exact: true }).getByRole('button', { name });
  for (const weekday of ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday']) {
    await expect(day(weekday)).toBeVisible();
  }
  for (const selector of ['.schedule-popup', '.repeat-controls .pc-pills', '.repeat-anchor']) {
    const bounds = await dialog.locator(selector).evaluate((element) => ({
      width: element.clientWidth,
      contentWidth: element.scrollWidth,
    }));
    expect(bounds.width, selector).toBeGreaterThan(0);
    expect(bounds.contentWidth, selector).toBeLessThanOrEqual(bounds.width);
  }

  await dialog.getByRole('spinbutton', { name: 'Repeat interval', exact: true }).fill('2');
  await day('Monday').click();
  await day('Friday').click();
  await day('Wednesday').click();
  await expect(day('Wednesday')).toHaveAttribute('aria-pressed', 'false');
  await date.click();
  await dialog.getByRole('button', { name: 'Save changes', exact: true }).click();
  await expect(dialog).not.toBeVisible();
  expect((await savedTask(request, task.id)).recurrence).toBe('RRULE:FREQ=WEEKLY;INTERVAL=2;BYDAY=MO,FR');
  // Closing the editor removes its task link, so reopen the task from a fresh page.
  await openTask(page, task.id);
  await expect(repeatRule).toHaveText('Every 2 weeks');
  await date.click();
  await expect(selectValue(dialog, 'Repeat')).toHaveText('Weekly');
  await expect(dialog.getByRole('spinbutton', { name: 'Repeat interval', exact: true })).toHaveValue('2');
  await expect(day('Monday')).toHaveAttribute('aria-pressed', 'true');
  await expect(day('Friday')).toHaveAttribute('aria-pressed', 'true');
  await completionAnchor.click();
  await expect(completionAnchor).toBeChecked();
  await expect(day('Monday')).toHaveCount(0);
  await date.click();
  await dialog.getByRole('button', { name: 'Save changes', exact: true }).click();
  await expect(dialog).not.toBeVisible();
  expect((await savedTask(request, task.id)).recurrence).toBe('every! 2 weeks');
  await openTask(page, task.id);
  await expect(repeatRule).toHaveText('Every 2 weeks · after completion');
  await date.click();
  await expect(completionAnchor).toBeChecked();
  await completionAnchor.click();
  await expect(completionAnchor).not.toBeChecked();
  await pick(dialog, 'Repeat', 'Monthly');
  await dialog.getByRole('spinbutton', { name: 'Repeat interval', exact: true }).fill('1');
  await pick(dialog, 'Day of month', 'Day 30');
  await date.click();
  await dialog.getByRole('button', { name: 'Save changes', exact: true }).click();
  await expect(dialog).not.toBeVisible();
  expect((await savedTask(request, task.id)).recurrence).toBe(
    'RRULE:FREQ=MONTHLY;INTERVAL=1;BYMONTHDAY=30,-1;BYSETPOS=1',
  );
  // The row reads the rule in words and keeps the stored rule in its title.
  await expect(
    page
      .locator('.task-row', { hasText: task.title })
      .getByTitle('RRULE:FREQ=MONTHLY;INTERVAL=1;BYMONTHDAY=30,-1;BYSETPOS=1'),
  ).toHaveText('Monthly on the 30th (or last day)');
  const step = await createTask(request, `Synthetic timed step ${crypto.randomUUID()}`, {
    kind: 'step',
    parent_id: task.id,
    due_date: '2030-01-03',
    duration_minutes: 30,
  });
  const stepDialog = await openTask(page, step.id, 'step');
  const stepDate = stepDialog.getByRole('button', {
    name: 'Date',
    exact: true,
  });
  await stepDate.click();
  // The time row: the shared times and Other (a time field), the chosen time on the right.
  const presets = stepDialog.getByRole('group', { name: 'Preset times', exact: true });
  const shownTime = stepDialog.locator('.schedule-time .schedule-section-value');
  const other = presets.getByRole('button', { name: 'Other', exact: true });
  await expect(shownTime).toHaveText('No time');
  await expect(timeField(stepDialog)).toHaveCount(0);
  await presets.getByRole('button', { name: '12:00', exact: true }).click();
  await expect(shownTime).toHaveText('12:00');
  await expect(presets.getByRole('button', { name: '12:00', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await other.click();
  await fillTime(stepDialog, '09:30');
  await expect(shownTime).toHaveText('09:30');
  await expect(other).toHaveAttribute('aria-pressed', 'true');
  await expectTime(stepDialog, '09:30');
  const closeGeometry = await stepDate.evaluate(async (button) => {
    if (!(button instanceof HTMLButtonElement)) throw new Error('Date trigger is not a button');
    const popup = document.querySelector<HTMLElement>('.schedule-popup');
    const extra = popup?.querySelector<HTMLElement>('.schedule-extra');
    if (!popup || !extra) throw new Error('Date picker is not open');
    const before = {
      width: popup.clientWidth,
      height: popup.clientHeight,
      extraHeight: extra.clientHeight,
    };
    button.click();
    await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
    return {
      before,
      after: {
        width: popup.clientWidth,
        height: popup.clientHeight,
        extraHeight: extra.clientHeight,
      },
    };
  });
  expect(closeGeometry.after).toEqual(closeGeometry.before);
  // Reopened, a time that is none of the shared ones comes back under Other.
  await stepDate.click();
  await expect(shownTime).toHaveText('09:30');
  await expect(other).toHaveAttribute('aria-pressed', 'true');
  await expectTime(stepDialog, '09:30');
  await stepDate.click();
  await stepDialog.getByRole('button', { name: 'Save changes', exact: true }).click();
  await expect(stepDialog).not.toBeVisible();
  const timed = await savedTask(request, step.id);
  expect(timed.kind).toBe('step');
  expect(timed.due_date).toBe('2030-01-03');
  expect(timed.due_datetime).toBe('2030-01-03T17:30:00.000Z');
  expect(timed.due_timezone).toBe('America/Los_Angeles');
});

test('a named dependency blocks a task until its real prerequisite is completed', async ({ page, request }) => {
  const task = await createTask(request, `Synthetic dependent outcome ${crypto.randomUUID()}`);
  const prerequisite = await createTask(request, `Synthetic prerequisite ${crypto.randomUUID()}`);
  const dialog = await openTask(page, task.id);
  const dependencies = dialog.getByRole('region', {
    name: 'Task dependencies',
    exact: true,
  });
  await expect(dependencies.getByText('Blocked', { exact: true })).toHaveCount(0);
  await dependencies.getByRole('button', { name: 'Add dependency', exact: true }).click();
  await dependencies.getByRole('textbox', { name: 'Search prerequisites', exact: true }).fill(prerequisite.title);
  await dependencies.getByRole('option', { name: prerequisite.title, exact: true }).click();
  await expect(dependencies.getByText('Blocked', { exact: true })).toBeVisible();
  await expect(dependencies.getByRole('button', { name: prerequisite.title, exact: true })).toBeVisible();
  await page.reload();
  await expect(dependencies.getByText('Blocked', { exact: true })).toBeVisible();
  const response = await request.post(`/api/tasks/v1/tasks/${prerequisite.id}:complete`, {
    headers: { 'x-csrf-token': '1', origin: 'http://127.0.0.1:8798' },
    data: { etag: prerequisite.etag, request_id: crypto.randomUUID() },
  });
  expect(response.status(), await response.text()).toBe(200);
  await page.reload();
  await expect(dependencies.getByText('Done', { exact: true })).toBeVisible();
  await expect(dependencies.getByText('Blocked', { exact: true })).toHaveCount(0);
  await dependencies
    .getByRole('button', {
      name: `Remove dependency ${prerequisite.title}`,
      exact: true,
    })
    .click();
  await expect(dependencies.getByRole('button', { name: prerequisite.title, exact: true })).toHaveCount(0);
  await page.reload();
  await expect(dependencies.getByRole('button', { name: prerequisite.title, exact: true })).toHaveCount(0);
  await expect(dependencies.getByText('Blocked', { exact: true })).toHaveCount(0);
});

test('picking Repeat on an undated staged task auto-fills a date, keeps the calendar open, and turns the task into an automatic Routine', async ({
  page,
  request,
}) => {
  const task = await createTask(request, `Synthetic undated repeat ${crypto.randomUUID()}`, {
    stage: 'committed',
    area: 'work',
  });
  const dialog = await openTask(page, task.id);
  await expect(selectValue(dialog, 'Planning stage')).toHaveText('Committed');
  await dialog.getByRole('button', { name: 'Date', exact: true }).click();
  const popup = dialog.getByRole('dialog', { name: 'Date picker', exact: true });
  await popup
    .getByRole('group', { name: 'Repeat presets', exact: true })
    .getByRole('button', { name: 'Weekdays', exact: true })
    .click();
  // Repeat auto-filled the first matching date, kept the popover open, and hid Stage behind the Routine note.
  await expect(popup).toBeVisible();
  await expect(dialog.getByRole('button', { name: 'Date', exact: true })).toContainText('Weekdays');
  await expect(dialog.getByRole('combobox', { name: /^Planning stage/u })).toHaveCount(0);
  await expect(
    dialog.getByText('Recurring task · automatic Routine, excluded from weekly/monthly planning.'),
  ).toBeVisible();
  // Adjusting the start date on the calendar keeps the Date popover open while Repeat is active.
  await popup.getByRole('gridcell').nth(15).click();
  await expect(popup).toBeVisible();
  await popup.press('Escape');
  await dialog.getByRole('button', { name: 'Save changes', exact: true }).click();
  await expect(dialog).not.toBeVisible();
  const saved = await savedTask(request, task.id);
  expect(saved.recurrence).toBe('RRULE:FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR');
  expect(saved.due_date).toBeTruthy();
  expect(saved.stage).toBe('none');
  expect(saved.planning_flags).toEqual(['routine']);
});

test('legacy manual flags survive unrelated edits, while choosing a stage leaves Parked and Waiting and clearing a deadline clears its lead', async ({
  page,
  request,
}) => {
  const task = await createTask(request, `Synthetic retained parked deadline ${crypto.randomUUID()}`, {
    due_date: '2030-03-15',
    deadline: '2030-03-29',
    area: 'work',
    effort: 'deep',
    planning_flags: ['parked', 'waiting', 'onhold'],
    lead_days: 14,
  });
  const dialog = await openTask(page, task.id);
  const stage = kitSelect(dialog, 'Planning stage');
  for (const name of ['In progress', 'Waiting', 'On hold', 'Parked'])
    await expect(dialog.getByRole('checkbox', { name, exact: true })).toHaveCount(0);
  await expect(stage.locator('.pc-select-value')).toHaveText('Parked');
  for (const name of ['Clear Waiting', 'Clear On hold'])
    await expect(dialog.getByRole('button', { name, exact: true })).toBeVisible();
  await expect(dialog.getByRole('switch', { name: 'Routine', exact: true })).toHaveCount(0);
  await pick(dialog, 'Task context', 'Personal');
  await dialog.getByRole('group', { name: 'Execution', exact: true }).getByText('Standalone', { exact: true }).click();
  await dialog.getByRole('button', { name: 'Save changes', exact: true }).click();
  await expect(dialog).not.toBeVisible();
  expect((await savedTask(request, task.id)).planning_flags).toEqual(['waiting', 'parked', 'onhold', 'task']);

  await openTask(page, task.id);
  await choose(page, stage, 'Committed');
  await dialog.getByRole('button', { name: 'Deadline', exact: true }).click();
  await dialog.getByRole('button', { name: 'No deadline', exact: true }).click();
  // Start ahead only shows while there is a deadline, as on the Mac.
  await expect(dialog.getByRole('spinbutton', { name: 'Start ahead amount', exact: true })).toHaveCount(0);
  await dialog.getByRole('button', { name: 'Save changes', exact: true }).click();
  await expect(dialog).not.toBeVisible();
  const cleared = await savedTask(request, task.id);
  expect(cleared.deadline || '').toBe('');
  expect(cleared.stage).toBe('committed');
  expect(cleared.lead_days ?? 0).toBe(0);
  expect(cleared.planning_flags).toEqual(['onhold', 'task']);
  expect(cleared).toMatchObject({
    due_date: '2030-03-15',
    area: 'personal',
    effort: 'deep',
  });
  await expect(dialog).not.toBeVisible();
  await openTask(page, task.id);
  await expect(stage.locator('.pc-select-value')).toHaveText('Committed');
  await expect(dialog.getByRole('spinbutton', { name: 'Start ahead amount', exact: true })).toHaveCount(0);
  await expect(dialog.getByRole('button', { name: 'Standalone', exact: true, pressed: true })).toBeVisible();
});

test('the initial children read finishes before adding, so new children cannot be overwritten', async ({
  page,
  request,
}) => {
  const parent = await createTask(request, `Synthetic initial read ${crypto.randomUUID()}`);
  const existing = await createTask(request, 'Synthetic child present before opening', { parent_id: parent.id });
  let releaseChildren!: () => void;
  let childrenRequested!: () => void;
  const heldChildren = new Promise<void>((resolve) => {
    releaseChildren = resolve;
  });
  const readingChildren = new Promise<void>((resolve) => {
    childrenRequested = resolve;
  });
  await page.route('**/api/tasks/v1/tasks?*', async (route) => {
    if (new URL(route.request().url()).searchParams.get('parent_id') === parent.id) {
      childrenRequested();
      await heldChildren;
    }
    await route.continue();
  });
  try {
    const dialog = await openTask(page, parent.id);
    await readingChildren;
    const children = dialog.getByRole('region', {
      name: 'Subtasks and steps',
      exact: true,
    });
    const dependencies = dialog.getByRole('region', {
      name: 'Task dependencies',
      exact: true,
    });
    const title = 'Synthetic child added after initial read';
    const name = children.getByRole('textbox', {
      name: 'New subtask',
      exact: true,
    });
    const addSubtask = children.getByRole('button', {
      name: 'Add subtask',
      exact: true,
    });
    const addDependency = dependencies.getByRole('button', {
      name: 'Add dependency',
      exact: true,
    });
    await expect(addSubtask).toBeDisabled();
    await expect(name).toHaveCount(0);
    // The task's dependencies came with GetTask: nothing to wait for.
    await expect(addDependency).toBeEnabled();
    const before = await request.get(`/api/tasks/v1/tasks?parent_id=${parent.id}`);
    expect(((await before.json()) as { tasks: SavedTask[] }).tasks.map((task) => task.id)).toEqual([existing.id]);
    releaseChildren();
    await expect(children.getByRole('button', { name: existing.title, exact: true })).toBeVisible();
    await expect(addSubtask).toBeEnabled();
    await addSubtask.click();
    await expect(name).toBeFocused();
    await name.fill(title);
    await children.getByRole('button', { name: 'Add', exact: true }).click();
    await expect(children.getByRole('button', { name: title, exact: true })).toBeVisible();
    await page.reload();
    await expect(children.getByRole('button', { name: existing.title, exact: true })).toBeVisible();
    await expect(children.getByRole('button', { name: title, exact: true })).toBeVisible();
    const after = await request.get(`/api/tasks/v1/tasks?parent_id=${parent.id}`);
    expect(((await after.json()) as { tasks: SavedTask[] }).tasks.map((task) => task.title).sort()).toEqual(
      [existing.title, title].sort(),
    );
  } finally {
    releaseChildren();
  }
});
