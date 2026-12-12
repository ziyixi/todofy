/** Where a floating panel goes beside its anchor: below it, above it when below does not fit, kept 8 px inside the
 * window either way (the Mac kit's overlay layout). Pure, so it is tested without a browser. */
export interface Rect {
  left: number;
  top: number;
  width: number;
  height: number;
}

export interface Size {
  width: number;
  height: number;
}

export const MARGIN = 8;
export const GAP = 4;

export interface Placement {
  left: number;
  top: number;
  /** Set when the panel is taller than the room on either side: it scrolls inside this height. */
  maxHeight?: number;
  side: 'below' | 'above';
}

/**
 * Places `panel` under `anchor` (aligned to its start, or to its end with `align: 'end'`), flipping above when there
 * is more room there, and clamping to the viewport.
 */
export function place(anchor: Rect, panel: Size, viewport: Size, align: 'start' | 'end' = 'start'): Placement {
  const below = viewport.height - (anchor.top + anchor.height) - GAP - MARGIN;
  const above = anchor.top - GAP - MARGIN;
  const side = panel.height <= below || below >= above ? 'below' : 'above';
  const room = side === 'below' ? below : above;
  const height = Math.min(panel.height, Math.max(room, 0));
  const top = side === 'below' ? anchor.top + anchor.height + GAP : anchor.top - GAP - height;
  const wanted = align === 'end' ? anchor.left + anchor.width - panel.width : anchor.left;
  const left = Math.max(MARGIN, Math.min(wanted, viewport.width - MARGIN - panel.width));
  return { left, top: Math.max(MARGIN, top), side, ...(height < panel.height ? { maxHeight: height } : {}) };
}

/** A point as a zero-size anchor (a right click's position). */
export function pointRect(x: number, y: number): Rect {
  return { left: x, top: y, width: 0, height: 0 };
}
