import { expect, test, type Locator, type Page } from '@playwright/test';
import { dragPlanHandle as drag } from './drag';
import {
  addDays,
  otherDays,
  readFocus,
  readPlan,
  stubPlanning,
  tasksToday,
  type Json,
  type PlanningRequest,
  type PlanningState,
  type SeedTask,
} from './planning-stub';
import { choose, settledBox } from './kit';

test.use({ serviceWorkers: 'block', timezoneId: 'America/Los_Angeles' });

const outcome = (id: string, title: string, fields: Partial<SeedTask> = {}): SeedTask => ({
  id,
  title,
  area: 'work',
  stage: 'committed',
  ...fields,
});
const step = (id: string, title: string, parent: string, fields: Partial<SeedTask> = {}): SeedTask => ({
  id,
  title,
  kind: 'step',
  parent_id: parent,
  ...fields,
});
/** The page's writes to Tasks at `path`, its query left out. */
const sent = (state: PlanningState, path: string) =>
  state.tasksRequests.filter((request) => request.method !== 'GET' && request.path.split('?')[0] === path);
/** A request's query parameter. */
const query = (request: PlanningRequest, name: string) => new URLSearchParams(request.path.split('?')[1]).get(name);
/** Every write the page sent, to Tasks or to Todofy. */
const writes = (state: PlanningState) =>
  [...state.tasksRequests, ...state.requests].filter((request) => request.method !== 'GET');

/** Opens Plan on Tasks' today, which the page's clock is set to. */
async function openPlan(page: Page, state: PlanningState, path = '/#/plan') {
  await page.clock.setFixedTime(new Date(`${state.today}T18:00:00Z`));
  await page.goto(path);
  await expect(page.getByRole('region', { name: 'Weekly goals' })).toBeVisible();
}
/** The task writes the host sends to the dev server's own Tasks API (estimates). */
function taskWrites(page: Page) {
  const writes: { path: string; mask: string | null; body: unknown }[] = [];
  page.on('request', (request) => {
    const url = new URL(request.url());
    if (url.pathname.startsWith('/api/tasks/v1/tasks/') && request.method() === 'PATCH')
      writes.push({
        path: url.pathname,
        mask: url.searchParams.get('update_mask'),
        body: request.postDataJSON(),
      });
  });
  return writes;
}
test('a weekly Bet is edited in place and saved once over its etag', async ({ page }) => {
  const week = (await readPlan()).week_start as string;
  const state = await stubPlanning(page, {
    tasks: [outcome('launch', 'Synthetic launch')],
    bets: [{ week_start: week, area: 'work', text: 'Synthetic work line' }],
  });
  const { etag } = ((await readPlan()).weekly_bets as Json[]).find((bet) => bet.name === `weeklyBets/${week}-work`)!;
  await openPlan(page, state);
  const goals = page.getByRole('region', { name: 'Weekly goals' });
  await goals.getByRole('button', { name: 'Edit work goal: Synthetic work line' }).click();
  const input = goals.getByRole('textbox', { name: "This week's work goal" });
  await expect(input).toBeFocused();
  await page.keyboard.type(' for review');
  await page.keyboard.press('Enter');
  await expect(
    goals.getByRole('button', {
      name: 'Edit work goal: Synthetic work line for review',
    }),
  ).toBeFocused();
  // The masked body holds the text; the etag shown goes beside it.
  const saved = sent(state, `/api/tasks/v1/weeklyBets/${week}-work`);
  expect(saved.map((request) => [request.body, query(request, 'etag')])).toEqual([
    [{ text: 'Synthetic work line for review' }, etag],
  ]);
});

test('the next weekly reset moves to another day and back to its Sunday', async ({ page }) => {
  const state = await stubPlanning(page, { tasks: [outcome('launch', 'Synthetic launch')] });
  const reset = async () => (await readPlan()).commitment_reset as Record<string, string>;
  const { reset_date: sunday } = await reset();
  const day = (date: string) =>
    new Intl.DateTimeFormat('en', { weekday: 'short', month: 'short', day: 'numeric', timeZone: 'UTC' }).format(
      new Date(`${date}T12:00:00Z`),
    );
  await openPlan(page, state);
  const committed = page.getByRole('region', { name: 'Committed', exact: true });
  const panel = page.getByRole('dialog', { name: 'Next weekly reset' });
  await committed.getByRole('button', { name: `Resets ${day(sunday!)}` }).click();
  await expect(panel).toContainText(`Those chosen on ${day(addDays(sunday!, -1))}`);
  // The panel opens inside the window, on the date it changes.
  const box = await settledBox(panel);
  expect(box.x).toBeGreaterThanOrEqual(8);
  expect(box.y + box.height).toBeLessThanOrEqual(page.viewportSize()!.height);
  const later = addDays(sunday!, 7);
  while ((await panel.locator(`[data-day="${later}"]:not([data-outside])`).count()) === 0)
    await panel.getByRole('button', { name: 'Next month' }).click();
  await panel.locator(`[data-day="${later}"]`).click();
  await expect(panel).toBeHidden();
  const moved = committed.getByRole('button', { name: `Resets ${day(later)}` });
  await expect(moved).toBeFocused();
  expect((await reset()).reset_date).toBe(later);

  // Week shows the same date, beside the count; it goes back from there, by keyboard.
  await page.getByRole('tab', { name: 'Week' }).click();
  await page.getByRole('button', { name: `Resets ${day(later)}` }).press('Enter');
  await expect(panel.locator(`[data-day="${later}"]`)).toBeFocused();
  await panel.getByRole('button', { name: `Back to ${day(sunday!)}` }).press('Enter');
  await expect(page.getByRole('button', { name: `Resets ${day(sunday!)}` })).toBeFocused();
  expect((await reset()).reset_date).toBe(sunday);
  expect(sent(state, '/api/tasks/v1/commitmentReset').map((request) => request.body)).toEqual([
    { reset_date: later },
    { reset_date: sunday },
  ]);
});

test('a Bet pasted beyond its limit says that no characters are left, clear of the heading at any width', async ({
  page,
}) => {
  const state = await stubPlanning(page, { tasks: [outcome('launch', 'Synthetic launch')] });
  await openPlan(page, state);
  const goals = page.getByRole('region', { name: 'Weekly goals' });
  await goals.getByRole('button', { name: /personal goal/iu }).click();
  await page.keyboard.insertText('Synthetic words '.repeat(12));
  const hint = goals.locator('.plus-bet-hint');
  await expect(hint).toHaveText('0 characters left · Enter to save · Esc to cancel');
  for (const width of [390, 768, 1000, 1200, 1440]) {
    await page.setViewportSize({ width, height: 844 });
    const heading = (await goals.getByText('Personal bet', { exact: true }).boundingBox())!;
    const line = (await hint.boundingBox())!;
    expect(line.x, `${width} px`).toBeGreaterThanOrEqual(heading.x + heading.width);
    expect(await hint.evaluate((shown) => shown.scrollWidth - shown.clientWidth, `${width} px`)).toBe(0);
  }
});

test('a waiting task shows in Blocked alone, and completing its prerequisite in Focus settles it', async ({ page }) => {
  // Focus completes the step in Tasks' own D1, on Tasks' today.
  const venue = crypto.randomUUID();
  const call = crypto.randomUUID();
  const state = await stubPlanning(page, {
    tasks: [
      outcome('launch', 'Synthetic launch', { dependencies: [call] }),
      outcome(venue, 'Synthetic venue booking'),
      step(call, 'Synthetic venue call', venue),
    ],
    queues: { [await tasksToday()]: [call] },
  });
  await openPlan(page, state);
  // The dependency was picked in Tasks' task details, which Plan opens (task-details specs cover the picker).
  // Waiting work is in Review's Blocked column, which says what it waits for, and nowhere else, even when committed.
  const waiting = page.getByRole('button', {
    name: /^Synthetic launch,.*Waiting for “Synthetic venue call”/u,
  });
  await expect(page.getByRole('region', { name: 'Blocked', exact: true }).locator(waiting)).toBeVisible();
  await expect(page.locator('[data-outcome-id="launch"]')).toHaveCount(1);

  await page.getByRole('link', { name: 'Focus', exact: true }).click();
  const slot = page.locator(`.plus-focus-slot[data-task-id="${call}"]`);
  await slot.getByRole('button', { name: 'Complete task: Synthetic venue call' }).click();
  await expect(slot.getByRole('button', { name: /^Complete task:/u })).toHaveCount(0);
  // A done prerequisite holds nothing: Plan says so with no call to Todofy, in Committed, its own lane.
  await page.getByRole('link', { name: 'Plan', exact: true }).click();
  await expect(waiting).toHaveCount(0);
  await expect(
    page.getByRole('region', { name: 'Committed', exact: true }).getByRole('button', {
      name: /^Synthetic launch, Prerequisites completed, /u,
    }),
  ).toBeVisible();
  expect(state.requests).toEqual([]);
});

test('Week schedules a step into a day and moves it to another, one Tasks MoveFocusStep each', async ({ page }) => {
  const intro = 'intro';
  const state = await stubPlanning(page, {
    tasks: [outcome('website', 'Synthetic website refresh'), step(intro, 'Synthetic introduction', 'website')],
  });
  // Two days of this week other than today.
  const [first, second] = otherDays(state.today) as [string, string];
  // Wide enough for all seven days side by side.
  await page.setViewportSize({ width: 1800, height: 1000 });
  await openPlan(page, state);
  await page.getByRole('tab', { name: 'Week', exact: true }).click();
  const tray = page.getByRole('region', {
    name: 'Next steps: Synthetic website refresh',
  });
  const thursday = page.locator(`.planning-calendar-day[data-date="${first}"]`);
  const friday = page.locator(`.planning-calendar-day[data-date="${second}"]`);
  await drag(
    page,
    tray.getByRole('button', { name: 'Drag step: Synthetic introduction' }),
    thursday.locator('.planning-day-end'),
  );
  const queue = async (date: string) =>
    ((await readFocus(date, date)).days as { task_ids?: string[] }[])[0]?.task_ids ?? [];
  await expect.poll(() => queue(first)).toEqual([intro]);
  await expect(page.locator('.plus-page-header .plus-spin')).toHaveCount(0);
  await drag(
    page,
    thursday.getByRole('button', {
      name: 'Drag scheduled step: Synthetic introduction',
    }),
    friday.locator('.planning-day-end'),
  );
  await expect.poll(() => queue(second)).toEqual([intro]);
  expect(await queue(first)).toEqual([]);
  // The task itself is untouched: two MoveFocusStep are the only writes.
  expect(
    writes(state).map(({ path, body: { request_id: requestId, ...body } }) => {
      expect(requestId).toMatch(/^[0-9a-f-]{36}$/u);
      return [path, body];
    }),
  ).toEqual([
    ['/api/tasks/v1/focusDays:moveStep', { task_id: intro, destination_day: first }],
    ['/api/tasks/v1/focusDays:moveStep', { task_id: intro, source_day: first, destination_day: second }],
  ]);
});

test('the keyboard moves a Committed card along its row, Escape puts it back, and Down from Week commits a candidate', async ({
  page,
}) => {
  const state = await stubPlanning(page, {
    tasks: [
      outcome('parent', 'Synthetic weekly outcome', { sort_order: 1 }),
      outcome('launch', 'Synthetic launch', { sort_order: 2 }),
      outcome('audit', 'Synthetic audit', { sort_order: 3 }),
      outcome('candidate', 'Synthetic week candidate', { stage: 'weekly' }),
    ],
  });
  await openPlan(page, state);
  const committed = page.getByRole('region', {
    name: 'Committed',
    exact: true,
  });
  const order = () =>
    committed
      .locator('.review-draggable [data-outcome-id]')
      .evaluateAll((nodes) => nodes.map((node) => node.getAttribute('data-outcome-id')));
  const lifted = page.locator('[data-dnd-overlay][data-dnd-dragging]');
  const slot = (id: string) =>
    page.locator('.review-draggable').filter({ has: page.locator(`[data-outcome-id="${id}"]`) });
  const handle = committed.getByRole('button', {
    name: /^Move outcome: Synthetic weekly outcome/u,
  });
  await expect.poll(order).toEqual(['parent', 'launch', 'audit']);
  // dnd-kit takes a key once the one before is done: the card is up and drawn over its place, or down again.
  const up = (place: Locator) =>
    expect
      .poll(async () => {
        const [card, over] = await Promise.all([lifted.boundingBox(), place.boundingBox()]);
        return !!card && !!over && Math.abs(card.x - over.x) < 8 && Math.abs(card.y - over.y) < 8;
      })
      .toBe(true);
  const down = () => expect(page.locator('.review-board .is-dragging')).toHaveCount(0);
  // Picked up, moved and put back with Escape: nothing changes, and focus stays.
  await handle.focus();
  await page.keyboard.press('Space');
  await expect(committed.locator('.is-dragging')).toHaveCount(1);
  await up(slot('parent'));
  await page.keyboard.press('ArrowRight');
  await page.keyboard.press('Escape');
  await expect(lifted).toHaveCount(0);
  await down();
  await expect(handle).toBeFocused();
  expect(await order()).toEqual(['parent', 'launch', 'audit']);
  expect(writes(state)).toEqual([]);
  // The cards sit side by side: Right two, Left one, dropped after the launch card.
  await page.keyboard.press('Space');
  await expect(committed.locator('.is-dragging')).toHaveCount(1);
  await up(slot('parent'));
  const after = committed.locator('.is-insert-after [data-outcome-id]');
  await page.keyboard.press('ArrowRight');
  await expect(after).toHaveAttribute('data-outcome-id', 'launch');
  await up(slot('launch'));
  await page.keyboard.press('ArrowRight');
  await expect(after).toHaveAttribute('data-outcome-id', 'audit');
  await up(slot('audit'));
  await page.keyboard.press('ArrowLeft');
  await expect(after).toHaveAttribute('data-outcome-id', 'launch');
  await up(slot('launch'));
  await page.keyboard.press('Space');
  await expect.poll(order).toEqual(['launch', 'parent', 'audit']);
  await expect(page.locator('[aria-busy=true]')).toHaveCount(0);
  await expect(handle).toBeFocused();
  expect(sent(state, '/api/tasks/v1/tasks:reorder').map((write) => write.body.lane_order)).toEqual([
    { lane: 'committed', task_ids: ['launch', 'parent', 'audit'] },
  ]);
  await expect(lifted).toHaveCount(0);
  await down();
  // Committed is the row under Week, so Down takes a Week card there: its stage.
  await page
    .getByRole('region', { name: 'Week', exact: true })
    .getByRole('button', { name: 'Move outcome: Synthetic week candidate' })
    .focus();
  await page.keyboard.press('Space');
  await up(slot('candidate'));
  await page.keyboard.press('ArrowDown');
  await expect
    .poll(async () => (await lifted.boundingBox())!.y - (await committed.boundingBox())!.y)
    .toBeGreaterThan(0);
  await page.keyboard.press('Space');
  await expect(committed.locator('[data-outcome-id="candidate"]')).toBeVisible();
  await expect
    .poll(() => sent(state, '/api/tasks/v1/tasks/candidate').map((write) => [query(write, 'update_mask'), write.body]))
    .toEqual([['stage', { stage: 'committed' }]]);
});

test('the weekly review link opens the checklist once and clears its parameter', async ({ page }) => {
  const state = await stubPlanning(page, {
    tasks: [outcome('launch', 'Synthetic launch')],
  });
  await openPlan(page, state, '/?review=1#/plan');
  const review = page.getByRole('region', { name: 'Weekly review' });
  await expect(review).toBeVisible();
  await expect.poll(() => new URL(page.url()).search).toBe('');
  await review.getByRole('button', { name: 'Close', exact: true }).click();
  await expect(review).toHaveCount(0);
  // Plan remembers the closed checklist; only the link's parameter could open it again.
  await expect
    .poll(() =>
      page.evaluate(() => {
        const saved: unknown = JSON.parse(localStorage.getItem('tasks.plan-view') ?? '{}');
        return (saved as { review?: { open?: boolean } }).review?.open;
      }),
    )
    .toBe(false);
  await page.reload();
  await expect(page.getByRole('region', { name: 'Weekly goals' })).toBeVisible();
  await expect(review).toHaveCount(0);
});

test('Add steps sends each new step with the time chosen beside it', async ({ page }) => {
  const website = crypto.randomUUID();
  const state = await stubPlanning(page, {
    tasks: [outcome(website, 'Synthetic website refresh')],
  });
  await openPlan(page, state);
  await page.getByRole('tab', { name: 'Week', exact: true }).click();
  const tray = page.getByRole('region', {
    name: 'Next steps: Synthetic website refresh',
  });
  await tray.getByRole('button', { name: 'Add steps to “Synthetic website refresh”' }).click();
  const input = tray.getByRole('textbox', { name: 'New step' });
  const time = tray.getByRole('button', { name: /^Estimate/u });
  await expect(input).toBeFocused();
  await expect(time).toHaveAccessibleName('Estimate: 30 min');
  // One 32px row: the input, then the time.
  const [field, select] = [(await input.boundingBox())!, (await time.boundingBox())!];
  expect(Math.round(select.height)).toBe(32);
  expect(Math.round(select.y)).toBe(Math.round(field.y));
  expect(select.x).toBeGreaterThan(field.x + field.width);
  // Chosen before typing: the cell stays open.
  await choose(page, time, '60 min');
  await expect(input).toBeVisible();
  await input.fill('Synthetic outline');
  await input.press('Enter');
  // One CreateTask: a step under the outcome, its time its duration.
  await expect
    .poll(() => sent(state, '/api/tasks/v1/tasks').map((write) => write.body))
    .toEqual([
      {
        title: 'Synthetic outline',
        parent_id: website,
        kind: 'step',
        duration_minutes: 60,
      },
    ]);
  // The read lists it as a step card with its time; the choice stays for the next.
  await expect(tray.getByRole('button', { name: /^Synthetic outline/u })).toContainText('1h');
  await expect(input).toBeFocused();
  await expect(time).toHaveAccessibleName('Estimate: 60 min');
  // Escape on the time closes the cell and goes back to the Add steps row; it opens again at 30.
  await time.press('Escape');
  const addSteps = tray.getByRole('button', {
    name: 'Add steps to “Synthetic website refresh”',
  });
  await expect(input).toHaveCount(0);
  await expect(addSteps).toBeFocused();
  await addSteps.click();
  await expect(time).toHaveAccessibleName('Estimate: 30 min');
});

test('Week hides Quick tasks before their Deadline start window and keeps ready or undated tasks', async ({
  page,
}, testInfo) => {
  const today = await tasksToday();
  const quick = (title: string, fields: Partial<SeedTask> = {}) =>
    outcome(crypto.randomUUID(), title, {
      stage: 'none',
      planning_flags: ['quick'],
      ...fields,
    });
  const state = await stubPlanning(page, {
    tasks: [
      quick('Synthetic quick future', {
        deadline: addDays(today, 8),
        lead_days: 7,
      }),
      quick('Synthetic quick ready', {
        deadline: addDays(today, 7),
        lead_days: 7,
      }),
      quick('Synthetic quick undated'),
    ],
  });
  await openPlan(page, state);
  await page.getByRole('tab', { name: 'Week', exact: true }).click();
  const tray = page.getByRole('region', { name: 'Quick tasks', exact: true });
  await expect(tray.locator('.planning-quick-card')).toHaveCount(2);
  await expect(tray.getByRole('button', { name: /^Synthetic quick future,/u })).toHaveCount(0);
  await expect(tray.getByRole('button', { name: /^Synthetic quick ready,/u })).toBeVisible();
  await expect(tray.getByRole('button', { name: /^Synthetic quick undated,/u })).toBeVisible();
  expect(writes(state)).toEqual([]);
  await page.screenshot({
    path: testInfo.outputPath('plan-quick-deadline-window.png'),
  });
});

test('a double-click opens the task details: a Committed card stays selected, and the rest of a double-click never closes or writes', async ({
  page,
}) => {
  const state = await stubPlanning(page, {
    tasks: [
      outcome('launch', 'Synthetic launch'),
      outcome('audit', 'Synthetic audit'),
      step('intro', 'Synthetic introduction', 'launch', {
        duration_minutes: 30,
      }),
      outcome('ink', 'Synthetic printer ink', {
        stage: 'none',
        planning_flags: ['quick'],
        area: 'personal',
      }),
    ],
  });
  const patches = taskWrites(page);
  await openPlan(page, state);
  await page.getByRole('tab', { name: 'Week', exact: true }).click();
  const grid = page.locator('.planning-commitment-grid');
  const open = page.getByRole('dialog');
  const audit = grid.getByRole('button', { name: /^Synthetic audit,/u });
  // A click selects, and a second keeps it selected.
  await audit.click();
  await audit.click();
  await expect(audit).toHaveClass(/is-selected/u);
  await expect(open).toHaveCount(0);
  await audit.dblclick();
  // Tasks' own details, as on the Mac.
  const panel = page.getByRole('dialog', { name: 'Task details' });
  await expect(panel).toBeVisible();
  await page.waitForTimeout(300);
  await expect(panel).toBeVisible();
  await expect(audit).toHaveClass(/is-selected/u);
  await page.keyboard.press('Escape');
  await expect(open).toHaveCount(0);
  await expect(audit).toBeFocused();
  // The tray's button opens the selected commitment too, and says which.
  await page.getByRole('button', { name: 'Steps & timing: Synthetic audit' }).click();
  await expect(panel).toBeVisible();
  await page.keyboard.press('Escape');

  // Elsewhere the first click opens; the second press and click land in the dialog.
  await grid.getByRole('button', { name: /^Synthetic launch,/u }).click();
  const openers = [
    [
      page
        .getByRole('region', { name: 'Next steps: Synthetic launch' })
        .getByRole('button', { name: /^Synthetic introduction/u }),
      'Step details',
    ],
    [page.locator('.planning-quick').getByRole('button', { name: /^Synthetic printer ink/u }), 'Task details'],
  ] as const;
  for (const [opener, name] of openers) {
    await opener.dblclick();
    const opened = page.getByRole('dialog', { name, exact: true });
    await expect(opened).toBeVisible();
    await page.waitForTimeout(300);
    await expect(opened).toBeVisible();
    expect(await opened.evaluate((node) => node.contains(document.activeElement))).toBe(true);
    await page.keyboard.press('Escape');
    await expect(open).toHaveCount(0);
    await expect(opener).toBeFocused();
  }
  await expect(
    page
      .getByRole('region', { name: 'Next steps: Synthetic launch' })
      .getByRole('button', { name: /^Synthetic introduction/u }),
  ).toContainText('30m');
  expect(patches).toEqual([]);
  expect(writes(state)).toEqual([]);
});
