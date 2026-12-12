/**
 * Test helpers for the kit's plain-DOM controls (`@ziyixi/ui-dom/testing`, tests only): find a select or date field
 * by its name and choose in it the way the owner does, by opening it and pressing an option or a day.
 */

/**
 * The kit trigger (a select or a date field) named `label`: its name is the label then its value ("label：value"),
 * or, with `showLabel`, the visible label it points to with aria-labelledby.
 */
export function kitTrigger(scope: ParentNode, label: string): HTMLButtonElement {
  const found = [...scope.querySelectorAll<HTMLButtonElement>('button.pc-select')].find((trigger) => {
    const name = trigger.getAttribute('aria-label');
    if (name !== null) return name.startsWith(`${label}：`) || name.startsWith(`${label}: `);
    const caption = trigger.getAttribute('aria-labelledby')?.split(' ')[0] ?? '';
    return trigger.ownerDocument.getElementById(caption)?.textContent === label;
  });
  if (found === undefined) throw new Error(`no kit control named ${label}`);
  return found;
}

/** The text a kit trigger shows (its value, or the placeholder). */
export function shownValue(trigger: HTMLElement): string {
  return trigger.querySelector('.pc-select-value')?.textContent ?? '';
}

/** The options of the open list, by their text. */
export function openOptions(): string[] {
  return [...document.querySelectorAll('.pc-pop [role="option"]')].map((option) => option.textContent);
}

/** Opens the kit select named `label` in `scope` and picks the option whose text is `option`. */
export function chooseOption(scope: ParentNode, label: string, option: string): void {
  kitTrigger(scope, label).click();
  const row = [...document.querySelectorAll<HTMLButtonElement>('.pc-pop [role="option"]')].find(
    (candidate) => candidate.textContent === option,
  );
  if (row === undefined) throw new Error(`no option ${option} in ${label}`);
  row.click();
}

/** In the open date panel, turns to the month of `day` (YYYY-MM-DD) and presses it. */
export function pickDay(day: string): void {
  const month = day.slice(0, 7);
  for (let turns = 0; turns < 240; turns++) {
    const calendar = document.querySelector<HTMLElement>('.pc-pop .pc-calendar');
    if (calendar === null) throw new Error('no date panel open');
    const shown = calendar.dataset['month'] ?? '';
    if (shown === month) break;
    calendar.querySelector<HTMLButtonElement>(`[data-turn="${shown < month ? 'next' : 'previous'}"]`)?.click();
  }
  const cell = document.querySelector<HTMLButtonElement>(`.pc-pop .pc-calendar-day[data-day="${day}"]`);
  if (cell === null) throw new Error(`no day ${day} in the panel`);
  cell.click();
}

/** Opens the kit date field named `label` in `scope` and picks `day` (YYYY-MM-DD). */
export function chooseDay(scope: ParentNode, label: string, day: string): void {
  kitTrigger(scope, label).click();
  pickDay(day);
}
