/* global document, innerWidth */
// The kit's controls on the built site, where jsdom cannot tell: how far around a control a finger reaches it, where the
// browser's own Tab goes on, and what a press and typed digits make of a time. The site's own pages only, no API.
import { existsSync, readFileSync } from 'node:fs';
import { extname, resolve, sep } from 'node:path';
import { expect, test } from '@playwright/test';

const DIST = resolve(process.env.TEST_SRCDIR ?? '', process.env.TEST_WORKSPACE ?? '', process.env.UI_DIST ?? '');
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css' };

/** Opens a component's page of the built site. */
async function open(page, id, section = 'components') {
  await page.route('**/*', async (route) => {
    const { pathname } = new URL(route.request().url());
    const file = resolve(DIST, `.${pathname === '/' ? '/index.html' : pathname}`);
    if (!file.startsWith(DIST + sep) || !existsSync(file)) return route.fulfill({ status: 404, body: '' });
    return route.fulfill({ body: readFileSync(file), contentType: TYPES[extname(file)] });
  });
  await page.goto(`https://ui.test/#/${section}/${id}`);
  await expect(page.locator('main h1')).toBeVisible();
}

/** How wide and high a control is drawn, and how wide and high the place around its middle is that a press reaches it from. */
const reach = (control) =>
  control.evaluate((element) => {
    element.scrollIntoView({ block: 'center' });
    const box = element.getBoundingClientRect();
    const reached = (x, y) => {
      const hit = document.elementFromPoint(box.x + box.width / 2 + x, box.y + box.height / 2 + y);
      return hit !== null && (element.contains(hit) || hit.closest('label')?.contains(element) === true);
    };
    const steps = (x, y) => {
      let count = 0;
      while (count < 200 && reached(x * (count + 1), y * (count + 1))) count += 1;
      return count;
    };
    return {
      drawn: [box.width, box.height].map(Math.round),
      wide: steps(-1, 0) + steps(1, 0) + 1,
      high: steps(0, -1) + steps(0, 1) + 1,
    };
  });

test.describe('on a phone', () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });

  for (const name of ['过去 24 小时的负载和任务', '最近的处理器']) {
    test(`${name}: a finger can follow a value without blocking vertical page scroll`, async ({ page }) => {
      await open(page, 'charts', 'foundations');
      const reader = page.getByRole('slider', { name: name + '，左右键逐点读' });
      await reader.scrollIntoViewIfNeeded();
      const box = await reader.boundingBox();
      expect(box).not.toBeNull();
      await page.touchscreen.tap(box.x + box.width / 4, box.y + box.height / 2);
      const index = Number(await reader.getAttribute('aria-valuenow'));
      const last = Number(await reader.getAttribute('aria-valuemax'));
      expect(last).toBeGreaterThan(4);
      expect(Math.abs(index - last / 4)).toBeLessThanOrEqual(1);
      await expect(reader).toHaveCSS('touch-action', 'pan-y');
    });
  }

  // [page, control, its drawn height, how wide and high it answers at least]
  for (const [id, selector, drawn, wide, high] of [
    ['segmented', '.pc-seg-option', 24, 40, 40],
    ['pager', '.pc-pager > .pc-icon-btn', 24, 30, 40],
    ['pills', '.pc-pill', 26, 30, 40],
    ['tag', '.pc-tag-remove', 14, 26, 32],
    ['switch', '.pc-switch', 19, 32, 32],
    ['checkbox', '.pc-check > input', 17, 32, 30],
  ])
    test(`a finger reaches a small control from around it, which looks the same: ${id}`, async ({ page }) => {
      await open(page, id);
      const place = await reach(page.locator(`main ${selector}`).nth(id === 'pills' ? 1 : 0));
      expect(place.drawn[1]).toBe(drawn);
      expect(place.wide).toBeGreaterThanOrEqual(wide);
      expect(place.high).toBeGreaterThanOrEqual(high);
    });

  test('a press just under a choice makes it, and each choice keeps its own box', async ({ page }) => {
    await open(page, 'pills');
    const pill = page.locator('main .pc-pill').nth(1);
    await pill.scrollIntoViewIfNeeded();
    const was = await pill.getAttribute('aria-pressed');
    const box = await pill.boundingBox();
    // A click and not a tap: Chromium itself moves a tap to the nearest thing to press.
    await page.mouse.click(box.x + box.width / 2, box.y + box.height + 5);
    await expect(pill).not.toHaveAttribute('aria-pressed', was);
    const taken = await page.locator('main .pc-pill').evaluateAll((pills) =>
      pills.filter((one) => {
        const { left, right, y, height } = one.getBoundingClientRect();
        return [left + 1, right - 1].some((x) => document.elementFromPoint(x, y + height / 2) !== one);
      }),
    );
    expect(taken).toHaveLength(0);
  });

  test('a row of choices wider than the phone takes a second line', async ({ page }) => {
    await open(page, 'segmented');
    const row = page.locator('main .pc-seg').first();
    const high = (await row.boundingBox()).height;
    await row.evaluate((element) => {
      for (const label of ['24 小时', '7 天', '30 天', '90 天', '11/20 – 11/26']) {
        const option = element.lastElementChild.cloneNode();
        option.textContent = label;
        element.append(option);
      }
    });
    const box = await row.boundingBox();
    expect(box.height).toBeGreaterThan(high);
    expect(box.x + box.width).toBeLessThanOrEqual(390 - 16);
    expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBe(0);
  });

  test("a toast stands above a suite's tabs", async ({ page }) => {
    await open(page, 'toast');
    await page.evaluate(() =>
      document.body.insertAdjacentHTML(
        'beforeend',
        '<div class="pc-suite"><nav class="pc-tabs"><a class="pc-tab" href="#/">总览</a></nav></div>',
      ),
    );
    await page.getByRole('button', { name: '保存设置' }).tap();
    const toast = await page.locator('.pc-toast').boundingBox();
    const tabs = await page.locator('.pc-suite .pc-tabs').boundingBox();
    expect(tabs.y + tabs.height).toBe(844);
    expect(toast.y + toast.height).toBeLessThan(tabs.y);
  });
});

test('Tab out of an open list goes to what follows its trigger, and Shift+Tab to what comes before it', async ({
  page,
}) => {
  await open(page, 'select');
  const triggers = page.locator('main .pc-select');
  await triggers.nth(0).focus();
  await page.keyboard.press('Enter');
  await expect(page.locator('.pc-pop')).toBeVisible();
  await page.keyboard.press('Tab');
  await expect(triggers.nth(1)).toBeFocused();
  await expect(page.locator('.pc-pop')).toHaveCount(0);
  await page.keyboard.press('Enter');
  await expect(page.locator('.pc-pop')).toBeVisible();
  await page.keyboard.press('Shift+Tab');
  await expect(triggers.nth(0)).toBeFocused();
  await expect(page.locator('.pc-pop')).toHaveCount(0);
});

test('Tab walks a date panel and closes it on its way to the next field', async ({ page }) => {
  await open(page, 'date-field');
  const triggers = page.locator('main .pc-select');
  await triggers.nth(0).click();
  await expect(page.locator('.pc-pop .pc-calendar-day[tabindex="0"]')).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(page.getByRole('button', { name: '今天', exact: true })).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(triggers.nth(1)).toBeFocused();
  await expect(page.locator('.pc-pop')).toHaveCount(0);
});

test('a time is pressed and typed over', async ({ page }) => {
  await open(page, 'time-field');
  const box = (name) => page.getByRole('textbox', { name, exact: true });
  for (const [field, typed, hours, minutes] of [
    ['开始', '1430', '14', '30'],
    ['结束', '0905', '09', '05'],
  ]) {
    await box(`${field}：时`).click();
    await page.keyboard.type(typed);
    // Leaving the field drops what makes no time.
    await page.locator('main h1').click();
    await expect(box(`${field}：时`)).toHaveValue(hours);
    await expect(box(`${field}：分`)).toHaveValue(minutes);
  }
});
