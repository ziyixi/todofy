import { expect, type Locator, type Page } from '@playwright/test';

/**
 * The component library's Select, DateField and TimeField are drawn by the kit (never the browser's own pop-ups), so a
 * test picks the way the owner does: open, then click. Their lists open in the page's top layer, or the open dialog's.
 */

const escaped = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
const pageOf = (scope: Locator | Page): Page => ('page' in scope ? scope.page() : scope);

/** A kit Select's trigger by its label: its name is the label, a colon and the value it shows. */
export function kitSelect(scope: Locator | Page, label: string): Locator {
  return scope.getByRole('button', { name: new RegExp(`^${escaped(label)}: `, 'u') });
}

/** The text a kit Select shows for its value. */
export function selectValue(scope: Locator | Page, label: string): Locator {
  return kitSelect(scope, label).locator('.pc-select-value');
}

/** Opens a kit Select and clicks the option named `option`. */
export async function choose(page: Page, trigger: Locator, option: string): Promise<void> {
  await trigger.click();
  await page.getByRole('option', { name: option, exact: true }).click();
}

/** Opens the kit Select labelled `label` in `scope` and clicks the option named `option`. */
export async function pick(scope: Locator | Page, label: string, option: string): Promise<void> {
  await choose(pageOf(scope), kitSelect(scope, label), option);
}

/** A kit TimeField (its hours and minutes boxes), by its label. */
export function timeField(scope: Locator | Page, label = 'Time'): Locator {
  return scope.getByRole('group', { name: label, exact: true });
}

/** Types HH:MM into a kit TimeField. */
export async function fillTime(scope: Locator | Page, time: string, label = 'Time'): Promise<void> {
  const [hours = '', minutes = ''] = time.split(':');
  await scope.getByRole('textbox', { name: `${label}: hours`, exact: true }).fill(hours);
  await scope.getByRole('textbox', { name: `${label}: minutes`, exact: true }).fill(minutes);
}

/** Expects a kit TimeField to show HH:MM. */
export async function expectTime(scope: Locator | Page, time: string, label = 'Time'): Promise<void> {
  const [hours = '', minutes = ''] = time.split(':');
  await expect(scope.getByRole('textbox', { name: `${label}: hours`, exact: true })).toHaveValue(hours);
  await expect(scope.getByRole('textbox', { name: `${label}: minutes`, exact: true })).toHaveValue(minutes);
}

/** Opens a kit DateField and clicks `day` (YYYY-MM-DD), turning the months with the panel's own buttons. */
export async function pickDay(page: Page, trigger: Locator, day: string): Promise<void> {
  await trigger.click();
  const panel = page.locator('.pc-date-panel');
  for (let turns = 0; turns < 24; turns += 1) {
    const cell = panel.locator(`[data-day="${day}"]:not([data-outside])`);
    if ((await cell.count()) > 0) {
      await cell.click();
      return;
    }
    const month = (await panel.locator('.pc-calendar').getAttribute('data-month')) ?? '';
    await panel.locator(`[data-turn="${day.slice(0, 7) < month ? 'previous' : 'next'}"]`).click();
  }
  throw new Error(`Day ${day} is out of reach`);
}

/** A box as Playwright measures it. */
export interface Box {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

/**
 * A popup's box once it has settled. The tests run with reduced motion (playwright.config.ts), so a kit popup no longer
 * grows in, but a Base UI popup is visible before its positioner has placed it, so one read right after it shows can
 * catch it in between: the box is read until two reads in a row agree. Read every popup's box this way.
 */
export async function settledBox(locator: Locator): Promise<Box> {
  const seen: { previous: Box | null; settled: Box | null } = { previous: null, settled: null };
  await expect
    .poll(async () => {
      const box = await locator.boundingBox();
      const { previous } = seen;
      if (
        box !== null &&
        previous !== null &&
        box.x === previous.x &&
        box.y === previous.y &&
        box.width === previous.width &&
        box.height === previous.height
      )
        seen.settled = box;
      seen.previous = box;
      return seen.settled !== null;
    })
    .toBe(true);
  if (seen.settled === null) throw new Error('the box never settled');
  return seen.settled;
}

/**
 * Reloads after a window closed. A window has an entry in the history, given back a moment after it closes (ui-kit's
 * back.ts), and that step back aborts a reload that has begun (`net::ERR_ABORTED`).
 */
export async function reloadAfterClosing(page: Page): Promise<void> {
  const entries = () => (window.history.state as { pcWindows?: number } | null)?.pcWindows ?? 0;
  await expect.poll(() => page.evaluate(entries)).toBe(0);
  await page.reload();
}
