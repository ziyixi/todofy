/**
 * Test helpers for apps that draw with the kit (`@ziyixi/ui-kit/testing`, imported only by tests). The kit's Select is
 * a button that opens its own list outside the page flow, so a test picks an option the way the owner does.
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
