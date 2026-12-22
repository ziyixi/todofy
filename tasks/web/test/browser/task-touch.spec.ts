import { expect, test, type CDPSession, type Locator } from '@playwright/test';
import { stubPlanning, tasksToday } from './planning-stub';
import { createResource, readTask } from './seed';

test.use({
  serviceWorkers: 'block',
  timezoneId: 'UTC',
  viewport: { width: 390, height: 844 },
  hasTouch: true,
  isMobile: true,
});

/** A finger on a row: down at its title, sideways by `dx` in steps, then up. */
async function swipe(touch: CDPSession, target: Locator, dx: number) {
  const box = await target.boundingBox();
  if (!box) throw new Error('Row is not visible');
  // Start where the whole swipe stays on screen.
  const x = dx > 0 ? box.x + 40 : box.x + box.width - 40;
  const y = box.y + box.height / 2;
  await touch.send('Input.dispatchTouchEvent', {
    type: 'touchStart',
    touchPoints: [{ x, y }],
  });
  for (let step = 1; step <= 8; step++)
    await touch.send('Input.dispatchTouchEvent', {
      type: 'touchMove',
      touchPoints: [{ x: x + (dx * step) / 8, y }],
    });
  await touch.send('Input.dispatchTouchEvent', {
    type: 'touchEnd',
    touchPoints: [],
  });
}

async function hold(touch: CDPSession, target: Locator, ms: number) {
  const box = await target.boundingBox();
  if (!box) throw new Error('Target is not visible');
  const point = { x: box.x + box.width / 2, y: box.y + box.height / 2 };
  await touch.send('Input.dispatchTouchEvent', {
    type: 'touchStart',
    touchPoints: [point],
  });
  await new Promise((resolve) => setTimeout(resolve, ms));
  return point;
}

test('on a phone a swipe right completes, a swipe left opens Date, a short swipe does nothing and a long press opens the menu', async ({
  page,
  request,
}) => {
  const run = crypto.randomUUID().slice(0, 8);
  const done = await createResource(request, 'tasks', {
    title: `Synthetic swipe done ${run}`,
  });
  const dated = await createResource(request, 'tasks', {
    title: `Synthetic swipe date ${run}`,
  });
  const read = (id: string) => readTask(request, id);
  await page.goto('/#/inbox');
  const row = (title: string) => page.locator('.task-row').filter({ has: page.getByText(title, { exact: true }) });
  await expect(row(dated.title)).toBeVisible();
  const touch = await page.context().newCDPSession(page);

  // A short swipe springs back without a write or opening the task.
  await swipe(touch, row(done.title), 40);
  await expect(page.getByRole('dialog')).toHaveCount(0);
  expect((await read(done.id)).completed ?? false).toBe(false);

  await swipe(touch, row(done.title), 140);
  await expect(page.locator('.notice')).toContainText('Task completed');
  await expect.poll(async () => (await read(done.id)).completed).toBe(true);
  // The completed row leaves the list; wait for the rows to settle before the next swipe.
  await expect(row(done.title)).toHaveCount(0);
  await expect(page.getByRole('dialog', { name: 'Task details' })).toHaveCount(0);

  await swipe(touch, row(dated.title), -140);
  const picker = page.getByRole('dialog', { name: /Date/u });
  await expect(picker).toBeVisible();
  await picker.getByRole('button', { name: /^Tomorrow/u }).click();
  await expect.poll(async () => (await read(dated.id)).due_date ?? '').not.toBe('');

  // A still long press opens the row's menu; no drag starts on the row itself.
  await hold(touch, page.getByText(dated.title, { exact: true }), 700);
  await expect(page.locator('.task-drag-preview')).toHaveCount(0);
  await touch.send('Input.dispatchTouchEvent', {
    type: 'touchEnd',
    touchPoints: [],
  });
  const menu = page.getByRole('menu', { name: `Actions for ${dated.title}` });
  await expect(menu).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(menu).toHaveCount(0);

  // The handle still drags by touch.
  await hold(touch, row(dated.title).locator('.drag-handle'), 250);
  const box = (await row(dated.title).boundingBox())!;
  await touch.send('Input.dispatchTouchEvent', {
    type: 'touchMove',
    touchPoints: [{ x: box.x + 20, y: box.y + box.height + 30 }],
  });
  await expect(page.locator('.task-drag-preview')).toBeVisible();
  await touch.send('Input.dispatchTouchEvent', {
    type: 'touchCancel',
    touchPoints: [],
  });
});

test('on a touch screen no button of Plan is out of sight, and a card shows its area with no grip over it', async ({
  page,
}) => {
  const today = await tasksToday();
  await stubPlanning(page, {
    tasks: [
      { id: 'launch', title: 'Synthetic launch', stage: 'committed', area: 'work' },
      { id: 'intro', title: 'Synthetic introduction', kind: 'step', parent_id: 'launch', sort_order: 1 },
      { id: 'layout', title: 'Synthetic layout', kind: 'step', parent_id: 'launch', sort_order: 2 },
    ],
    queues: { [today]: ['layout'] },
  });
  await page.goto('/#/plan');
  /** The buttons that take a tap although nothing of them is drawn. */
  const unseen = () =>
    page
      .locator('.plus-root button:enabled')
      .evaluateAll((buttons) =>
        buttons
          .filter((button) => button.checkVisibility())
          .filter((button) => Number(getComputedStyle(button).opacity) === 0)
          .filter((button) => getComputedStyle(button).pointerEvents !== 'none')
          .map((button) => button.getAttribute('aria-label')),
      );
  const drawn = (card: Locator) =>
    card.evaluate((element) => ({
      grip: getComputedStyle(element.querySelector('.review-drag-handle')!).opacity,
      area: getComputedStyle(element.querySelector('.planning-outcome-card')!, '::before').opacity,
    }));
  const committed = page.getByRole('region', { name: 'Committed', exact: true }).locator('.review-draggable');
  await expect(committed).toBeVisible();
  expect(await unseen()).toEqual([]);
  expect(await drawn(committed)).toEqual({ grip: '0', area: '1' });
  await page.getByRole('tab', { name: 'Week', exact: true }).click();
  const scheduled = page.locator('.planning-calendar-step[data-task-id="layout"]');
  await expect(scheduled).toBeVisible();
  expect(await unseen()).toEqual([]);
  expect(await drawn(page.locator('.planning-commitment'))).toEqual({ grip: '0', area: '1' });
  // The step's own Remove is large enough for a finger, and clear of its check.
  const remove = (await scheduled.getByRole('button', { name: /^Remove from/u }).boundingBox())!;
  const check = (await scheduled.getByRole('button', { name: /^Complete task/u }).boundingBox())!;
  expect(Math.min(remove.width, remove.height)).toBeGreaterThanOrEqual(28);
  expect(remove.x).toBeGreaterThanOrEqual(check.x + check.width);
});
