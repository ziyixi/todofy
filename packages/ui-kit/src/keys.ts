/** How the kit's lists answer the keyboard: plain functions, shared by the React kit and the plain-DOM builders. */

/**
 * The next index for an arrow, Home or End key over `count` items, or null for any other key. From no item (-1, a list
 * opened with the mouse) an arrow forward goes to the first and one back to the last.
 */
export function moveIndex(key: string, index: number, count: number): number | null {
  if (count === 0) return null;
  if (key === 'ArrowRight' || key === 'ArrowDown') return (index + 1) % count;
  if (key === 'ArrowLeft' || key === 'ArrowUp') return (index <= 0 ? count : index) - 1;
  if (key === 'Home') return 0;
  if (key === 'End') return count - 1;
  return null;
}

/** The index of the next selectable row after `from` whose label starts with `letter` (type to jump). */
export function typeahead(
  rows: readonly { readonly label: string; readonly disabled?: boolean | undefined }[],
  from: number,
  letter: string,
): number {
  const wanted = letter.toLocaleLowerCase();
  for (let step = 1; step <= rows.length; step++) {
    const index = (from + step) % rows.length;
    const row = rows[index];
    if (row && !row.disabled && row.label.toLocaleLowerCase().startsWith(wanted)) return index;
  }
  return from;
}

/** What Tab stops at; a list's rows (tabindex -1) are reached with the arrows. */
const STOPS = 'a[href], button, input, select, textarea, summary, [tabindex], [contenteditable="true"]';

/** Whether a Tab (`back`: Shift+Tab) from the focus inside `panel` finds nothing more to stop at in it. */
export function tabLeaves(panel: Element, back: boolean): boolean {
  const from = document.activeElement;
  if (from === null || !panel.contains(from)) return false;
  const wanted = back ? Node.DOCUMENT_POSITION_PRECEDING : Node.DOCUMENT_POSITION_FOLLOWING;
  return ![...panel.querySelectorAll<HTMLElement>(STOPS)].some(
    (stop) =>
      stop.tabIndex >= 0 &&
      !stop.matches(':disabled') &&
      stop.closest('[hidden]') === null &&
      (from.compareDocumentPosition(stop) & wanted) !== 0,
  );
}
