import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Locator, type Page } from '@playwright/test';
import {
  addRecord,
  readFocus,
  readTimer,
  stopTimer,
  stubPlanning,
  tasksToday,
  type Json,
  type PlanningState,
  type SeedTask,
} from './planning-stub';

// "Still going?": Focus runs on the dev server's D1 and real clock, and says when a session asks; the page runs on
// Playwright's clock, which jumps three hours as on a computer that slept, so the page asks while the server's session
// is seconds old. What the server then saves of a real long session is the Worker's own tests' to check.
test.use({ serviceWorkers: 'block', timezoneId: 'America/Los_Angeles' });
test.afterEach(async ({ page }) => {
  await page.unrouteAll({ behavior: 'wait' });
  // No session outlives its test (stopTimer).
  await stopTimer();
});

const OUTCOME = crypto.randomUUID();
const STEP = crypto.randomUUID();
const TITLE = 'Compare the three synthetic outlines and write one page';
const tasks: SeedTask[] = [
  { id: OUTCOME, title: 'Synthetic research plan', area: 'work', stage: 'committed' },
  { id: STEP, title: TITLE, kind: 'step', parent_id: OUTCOME, duration_minutes: 45 },
];
const QUESTION = /^Started (yesterday )?\d\d:\d\d\. Still going\?$/u;
const WIDTHS = [1440, 390];

const bar = (page: Page) => page.getByRole('complementary', { name: 'Focus' });
const hero = (page: Page) => page.getByRole('region', { name: 'In focus' });
const times = (surface: Locator) => surface.getByRole('group', { name: 'Time to log' });
/** The bodies of the page's timer commands so far, first to last. */
const timerCommands = (state: PlanningState) =>
  state.tasksRequests.filter((sent) => sent.path === '/api/tasks/v1/focusTimer:command').map((sent) => sent.body);

/** Focus with the step's session just started, on a clock the test moves. */
async function startSession(page: Page) {
  const today = await tasksToday();
  const state = await stubPlanning(page, { tasks, queues: { [today]: [STEP] } });
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.clock.install();
  await page.goto('/#/focus');
  await page.getByRole('button', { name: `Start: ${TITLE}` }).click();
  await expect(bar(page).locator('small')).toHaveText('In focus');
  return state;
}
/** The computer sleeps 3 hours 12 minutes, past the 90 minutes a 45-minute step asks after. */
async function sleep(page: Page) {
  await page.clock.fastForward('03:12:00');
  await expect(bar(page).getByText(QUESTION)).toBeVisible();
}
/** Neither sideways scroll nor a serious accessibility finding in `selector`, at the window's present size. */
async function sound(page: Page, selector: string) {
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  const { violations } = await new AxeBuilder({ page })
    .include(selector)
    .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'])
    .analyze();
  expect(violations.filter(({ impact }) => impact === 'serious' || impact === 'critical')).toEqual([]);
}
/** The controls of a surface: each inside it, whole, and none touching another. */
async function apart(surface: Locator) {
  const { problems, count } = await surface.evaluate((root) => {
    const outer = root.getBoundingClientRect();
    const controls = [...root.querySelectorAll('button')].map((button) => ({
      name: button.getAttribute('aria-label') ?? button.textContent,
      cut: button.scrollWidth > button.clientWidth + 1,
      box: button.getBoundingClientRect(),
    }));
    const out = ({ box }: (typeof controls)[number]) =>
      box.left < outer.left || box.right > outer.right || box.top < outer.top || box.bottom > outer.bottom;
    return {
      count: controls.length,
      problems: [
        ...controls.filter((control) => control.cut || out(control)).map(({ name }) => `${name} is cut`),
        ...controls.flatMap((a, index) =>
          controls
            .slice(index + 1)
            .filter(
              (b) =>
                Math.min(a.box.right, b.box.right) > Math.max(a.box.left, b.box.left) &&
                Math.min(a.box.bottom, b.box.bottom) > Math.max(a.box.top, b.box.top),
            )
            .map((b) => `${a.name} covers ${b.name}`),
        ),
      ],
    };
  });
  expect(count).toBeGreaterThan(0);
  expect(problems).toEqual([]);
}

test('after a sleep the bar asks over another page, and Stop saves the chosen time', async ({ page }) => {
  const state = await startSession(page);
  await page.getByRole('link', { name: 'Today', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Today', exact: true })).toBeVisible();
  await sleep(page);
  await expect(times(bar(page)).getByRole('button')).toHaveText(['45m', '1h', '1h 15m', 'All']);
  // The clock is nowhere while it asks.
  await expect(bar(page).locator('output')).toHaveCount(0);
  await expect(bar(page).getByText('45m to log')).toBeVisible();
  for (const width of WIDTHS) {
    await page.setViewportSize({ width, height: 900 });
    await sound(page, '.plus-timer-bar');
    await apart(bar(page));
    const question = (await bar(page).getByText(QUESTION).boundingBox())!;
    const choices = (await times(bar(page)).boundingBox())!;
    const still = (await bar(page).getByRole('button', { name: 'Still going' }).boundingBox())!;
    // The question and the choices share the first line, or the choices take one of their own on a phone.
    expect(question.height).toBeLessThan(20);
    if (width === 390) expect(choices.y).toBeGreaterThanOrEqual(question.y + question.height);
    else expect(Math.abs(choices.y + choices.height / 2 - (question.y + question.height / 2))).toBeLessThan(3);
    expect(still.y).toBeGreaterThanOrEqual(choices.y + choices.height);
  }
  await times(bar(page)).getByRole('button', { name: '1h', exact: true }).click();
  await expect(bar(page).getByText('1h to log')).toBeVisible();
  // Asking and choosing send nothing.
  expect(timerCommands(state).map((body) => body.action)).toEqual(['start']);
  await bar(page).getByRole('button', { name: 'Stop session' }).click();
  await expect(bar(page)).toHaveCount(0);
  expect(timerCommands(state).at(-1)).toMatchObject({ action: 'stop', recorded_seconds: 3600 });
  expect((await readTimer()).state).toBe('idle');
});

test('the session card and the mini timer share the choice; Still going keeps the session, Done stops and completes', async ({
  page,
}) => {
  const state = await startSession(page);
  const [pip] = await Promise.all([
    page.context().waitForEvent('page'),
    bar(page).getByRole('button', { name: 'Mini timer' }).click(),
  ]);
  await pip.setViewportSize({ width: 320, height: 120 });
  await sleep(page);
  await expect(hero(page).getByText('Still going?', { exact: true })).toBeVisible();
  await expect(hero(page).locator('.plus-focus-hero-actions button')).toHaveText(['Done', 'Stop', 'Still going']);
  // The longest time stays clear of the ring around it.
  await times(hero(page)).getByRole('button', { name: 'All: 3h 12m' }).click();
  const ring = hero(page).getByRole('timer');
  await expect(ring.locator('strong')).toHaveText('3h 12m');
  for (const width of WIDTHS) {
    await page.setViewportSize({ width, height: 900 });
    await sound(page, '.plus-focus-hero');
    await apart(hero(page));
    const written = (await ring.locator('strong').boundingBox())!;
    expect(written.width).toBeLessThan((await ring.boundingBox())!.width * 0.75);
  }
  await page.setViewportSize({ width: 1440, height: 900 });
  await times(hero(page)).getByRole('button', { name: '1h 15m' }).click();
  await expect(hero(page).getByRole('timer')).toHaveText('1h 15mto log');
  await expect(times(bar(page)).getByRole('button', { name: '1h 15m' })).toHaveAttribute('aria-pressed', 'true');
  await expect(pip.getByRole('status')).toHaveText(QUESTION);
  await expect(pip.getByRole('button', { name: `Stop and save 1h 15m: ${TITLE}` })).toHaveText('1h 15m');
  // Every size Chrome lets the window have shows the question and its answers whole.
  for (const size of [
    { width: 320, height: 64 },
    { width: 320, height: 120 },
    { width: 260, height: 100 },
    { width: 420, height: 240 },
  ]) {
    await pip.setViewportSize(size);
    await apart(pip.locator('.mini'));
    const { width, height } = await pip.evaluate(() => {
      const { scrollWidth, scrollHeight } = document.documentElement;
      return { width: scrollWidth, height: scrollHeight };
    });
    expect(width).toBeLessThanOrEqual(size.width);
    expect(height).toBeLessThanOrEqual(size.height);
  }

  const before = await readTimer();
  await pip.getByRole('button', { name: `Still going: ${TITLE}` }).click();
  // The server's session is seconds old, so it asks again at the same counted time, which this page is past: the
  // question stays, and the choice goes back to the suggestion with the timer's new state.
  await expect(times(hero(page)).getByRole('button', { name: '45m' })).toHaveAttribute('aria-pressed', 'true');
  expect(timerCommands(state).at(-1)).toMatchObject({ action: 'keep', etag: before.etag });
  const kept = await readTimer();
  expect(kept.state).toBe('running');
  expect(kept.etag).not.toBe(before.etag);

  await hero(page)
    .getByRole('button', { name: `Done: ${TITLE}` })
    .click();
  await expect(bar(page)).toHaveCount(0);
  const writes = state.tasksRequests.filter(({ method }) => method === 'POST').slice(-2);
  expect(writes.map(({ path }) => path)).toEqual([
    '/api/tasks/v1/focusTimer:command',
    `/api/tasks/v1/tasks/${STEP}:complete`,
  ]);
  expect(writes[0]!.body).toMatchObject({ action: 'stop', recorded_seconds: 2700, etag: kept.etag });
});

test('a record shorter than its clock says so, and Log it all saves the clock’s whole minutes', async ({ page }) => {
  const today = await tasksToday();
  await stubPlanning(page, { tasks, queues: { [today]: [STEP] } });
  await addRecord(STEP, today, 45, 'work');
  // A session's record, as the dev server cannot make one that ran for hours: its clock is added to what it answers.
  await page.route('**/api/tasks/v1/focusDays?*', async (route) => {
    const response = await route.fetch();
    const read = (await response.json()) as { entries?: Json[] };
    for (const entry of read.entries ?? [])
      if (entry.task_id === STEP)
        Object.assign(entry, { source: 'timer', start_time: `${today}T20:46:00Z`, clock_seconds: 11_530 });
    await route.fulfill({ response, json: read });
  });
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto('/#/focus');
  const logged = page.getByRole('button', { name: `45m logged (${TITLE})` });
  const records = page.getByRole('dialog', { name: `Time records · ${TITLE}` });
  for (const width of WIDTHS) {
    await page.setViewportSize({ width, height: 900 });
    await logged.click();
    const line = records.getByText('The clock ran 3h 12m.');
    await expect(line).toBeVisible();
    // Under the record's minutes, on their left edge.
    const minutes = (await records.getByRole('spinbutton').boundingBox())!;
    const text = (await line.boundingBox())!;
    expect(text.y).toBeGreaterThanOrEqual(minutes.y + minutes.height);
    expect(Math.abs(text.x - minutes.x)).toBeLessThan(1);
    await sound(page, '.plus-focus-entries');
    await apart(records);
    await page.keyboard.press('Escape');
    await expect(records).toHaveCount(0);
  }
  await logged.click();
  await records.getByRole('button', { name: 'Log it all: 3h 12m' }).click();
  await expect(records.getByRole('spinbutton')).toHaveValue('192');
  await expect(records.getByText(/The clock ran/u)).toHaveCount(0);
  const saved = (await readFocus(today, today)).entries as Json[];
  expect(saved.filter((entry) => entry.task_id === STEP).map((entry) => entry.seconds)).toEqual([192 * 60]);
});
