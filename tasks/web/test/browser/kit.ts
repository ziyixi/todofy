import type { Locator, Page } from '@playwright/test';

/**
 * The component library's Select and DateField are buttons that open their own panels (in the page's top layer, or the
 * open dialog's), so a test picks the way the owner does: open, then click.
 */

/** Opens a kit Select and clicks the option named `option`. */
export async function choose(page: Page, trigger: Locator, option: string): Promise<void> {
  await trigger.click();
  await page.getByRole('option', { name: option, exact: true }).click();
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
