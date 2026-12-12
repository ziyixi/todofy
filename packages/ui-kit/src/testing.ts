/**
 * Test helpers for apps that draw with the kit (`@ziyixi/ui-kit/testing`, imported only by tests). The kit's Select and
 * DateField are buttons that open their own panels outside the page flow, so a test picks the way the owner does.
 */

/** What the helpers need from a user-event instance (`userEvent.setup()`). */
export interface Clicker {
  click: (element: Element) => Promise<void>;
}

/** Opens a kit Select (its trigger, found by its label) and clicks the option whose text is or matches `option`. */
export async function chooseOption(user: Clicker, trigger: Element, option: string | RegExp): Promise<void> {
  await user.click(trigger);
  const rows = Array.from(document.querySelectorAll<HTMLElement>('[role="option"]'));
  const row = rows.find((element) => {
    const text = element.textContent?.trim() ?? '';
    return typeof option === 'string' ? text === option : option.test(text);
  });
  if (!row)
    throw new Error(
      `No option ${String(option)}; the list has: ${rows.map((element) => element.textContent).join(' | ')}`,
    );
  await user.click(row);
}

/**
 * Opens a kit DateField (its trigger) and clicks `day` (YYYY-MM-DD) in its panel, turning the months with the panel's
 * own 上个月/下个月 buttons. Throws when the day is outside the field's min/max.
 */
export async function chooseDay(user: Clicker, trigger: Element, day: string): Promise<void> {
  await user.click(trigger);
  for (let turns = 0; turns < 240; turns += 1) {
    const cell = document.querySelector<HTMLElement>(`.pc-date-panel [data-day="${day}"]:not([data-outside])`);
    if (cell) {
      if (cell.getAttribute('aria-disabled') === 'true') throw new Error(`Day ${day} cannot be chosen here`);
      await user.click(cell);
      return;
    }
    const title = document.querySelector('.pc-date-panel .pc-calendar-title')?.textContent ?? '';
    const shown = /^(\d{4})年(\d{1,2})月$/.exec(title);
    if (!shown) throw new Error('No date panel is open');
    const month = `${shown[1] ?? ''}-${(shown[2] ?? '').padStart(2, '0')}`;
    const turn = document.querySelector<HTMLElement>(
      `.pc-date-panel button[aria-label="${day.slice(0, 7) < month ? '上个月' : '下个月'}"]`,
    );
    if (!turn) throw new Error('The date panel has no month buttons');
    await user.click(turn);
  }
  throw new Error(`Day ${day} is out of reach`);
}
