/** A panel hung on a button of the shelf or its bar: one at a time, and its own button closes it too. */
import { openPopover, type CloseReason, type Popover } from '@ziyixi/ui-dom';

let open: { readonly anchor: HTMLElement; readonly popover: Popover } | null = null;

export function closePanel(): void {
  open?.popover.close('pick');
}

// A piece opens over the shelf, also one that was asked for a while ago: nothing may stay hanging over its notes.
addEventListener('hashchange', closePanel);

/** Whether a panel hangs on a button inside `root`, which must then stay where it is. */
export const panelIn = (root: HTMLElement): boolean => open !== null && root.contains(open.anchor);

/** The press beside a panel only closes it: the piece that lies there must not open. */
function dropClick(): void {
  const drop = (event: Event): void => {
    event.stopPropagation();
    event.preventDefault();
  };
  addEventListener('click', drop, { capture: true, once: true });
  // A finger that moved clicks nothing: the next press counts again.
  addEventListener('pointerdown', () => removeEventListener('click', drop, true), { capture: true, once: true });
}

export function openPanel(
  anchor: HTMLElement,
  label: string,
  content: HTMLElement,
  onClose: (reason: CloseReason) => void = () => undefined,
): void {
  const again = open?.anchor === anchor;
  closePanel();
  if (again) return;
  const popover = openPopover(anchor, content, {
    role: 'dialog',
    label,
    align: 'end',
    onClose: (reason) => {
      open = null;
      if (reason === 'outside') dropClick();
      onClose(reason);
    },
  });
  open = { anchor, popover };
}
