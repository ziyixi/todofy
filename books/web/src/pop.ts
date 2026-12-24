/** A small card beside a place on the page, in the kit's floating panel: a selection has no element to hang it from. */
import { el, openPopover, type CloseReason, type Popover } from '@ziyixi/ui-dom';

export interface Box {
  readonly left: number;
  readonly top: number;
  readonly width: number;
  readonly height: number;
}

let open: Popover | null = null;
let closedAt = -Infinity;

export function hidePop(): void {
  open?.close('pick');
}

/** Whether a card is open, or the press being handled has just closed one. */
export const popBusy = (): boolean => open !== null || performance.now() - closedAt < 250;

export function popAt(box: Box, content: Node, label: string, onClose?: (reason: CloseReason) => void): void {
  hidePop();
  const spot = el('span', { class: 'pop-spot', 'aria-hidden': 'true' });
  for (const side of ['left', 'top', 'width', 'height'] as const) spot.style[side] = `${String(box[side])}px`;
  document.body.append(spot);
  open = openPopover(spot, content, {
    role: 'dialog',
    label,
    onClose: (reason) => {
      spot.remove();
      open = null;
      closedAt = performance.now();
      onClose?.(reason);
    },
  });
}
