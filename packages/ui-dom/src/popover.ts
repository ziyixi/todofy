/**
 * The kit's floating panel and icons for plain DOM: the same `.pc-pop` glass panel the React kit draws beside its
 * anchor (below, or above when there is more room there, 8 px inside the window), closed by Escape, a press outside
 * or the focus leaving it. Tab past its last stop goes on from the anchor, as if the panel were not there.
 */
import { KIT_ICON_PATHS, place, tabLeaves, type KitIconName } from '@ziyixi/ui-kit/plain';

const SVG = 'http://www.w3.org/2000/svg';

/** One of the kit's icons, hidden from assistive technology (the control around it carries the name). */
export function kitIcon(name: KitIconName, strokeWidth = 1.8): SVGSVGElement {
  const svg = document.createElementNS(SVG, 'svg');
  for (const [attribute, value] of [
    ['viewBox', '0 0 24 24'],
    ['fill', 'none'],
    ['stroke', 'currentColor'],
    ['stroke-width', String(strokeWidth)],
    ['stroke-linecap', 'round'],
    ['stroke-linejoin', 'round'],
    ['aria-hidden', 'true'],
    ['focusable', 'false'],
  ] as const)
    svg.setAttribute(attribute, value);
  const path = document.createElementNS(SVG, 'path');
  path.setAttribute('d', KIT_ICON_PATHS[name]);
  svg.append(path);
  return svg;
}

/** Why a panel closed: Escape (focus goes back to its trigger), a press outside, focus leaving it, or a pick. */
export type CloseReason = 'escape' | 'outside' | 'blur' | 'pick';

export interface PopoverOptions {
  /** Runs once, after the panel is gone. */
  readonly onClose: (reason: CloseReason) => void;
  readonly align?: 'start' | 'end';
  /** The panel's own role and name (a date panel is a dialog). */
  readonly role?: string;
  readonly label?: string;
}

export interface Popover {
  readonly panel: HTMLElement;
  /** Closes the panel (again is a no-op). */
  readonly close: (reason: CloseReason) => void;
}

/** Hangs `content` in a glass panel beside `anchor`, above everything (inside the open dialog the anchor sits in). */
export function openPopover(anchor: HTMLElement, content: Node, options: PopoverOptions): Popover {
  const panel = document.createElement('div');
  panel.className = 'pc-pop';
  if (options.role !== undefined) panel.setAttribute('role', options.role);
  if (options.label !== undefined) panel.setAttribute('aria-label', options.label);
  panel.style.left = '0px';
  panel.style.top = '0px';
  panel.append(content);
  // Inside a modal <dialog> the panel must live in the dialog's top layer, or the dialog's backdrop covers it.
  (anchor.closest('dialog[open]') ?? document.body).append(panel);
  const supportsPopover = typeof panel.showPopover === 'function';
  if (supportsPopover) {
    panel.setAttribute('popover', 'manual');
    try {
      if (!panel.matches(':popover-open')) panel.showPopover();
    } catch {
      // Ignore non-rendered test nodes.
    }
  }

  const position = () => {
    panel.style.maxHeight = '';
    const at = place(
      anchor.getBoundingClientRect(),
      { width: panel.offsetWidth, height: panel.scrollHeight },
      { width: window.innerWidth, height: window.innerHeight },
      options.align,
    );
    panel.style.left = `${String(at.left)}px`;
    panel.style.top = `${String(at.top)}px`;
    if (at.maxHeight !== undefined) panel.style.maxHeight = `${String(at.maxHeight)}px`;
    panel.dataset['side'] = at.side;
  };
  const inside = (node: EventTarget | null) => node instanceof Node && (panel.contains(node) || anchor.contains(node));
  const onPointerDown = (event: PointerEvent) => {
    if (!inside(event.target)) close('outside');
  };
  const onKeyDown = (event: KeyboardEvent) => {
    if (event.key === 'Tab' && tabLeaves(panel, event.shiftKey)) {
      // The panel is the last thing in the page, so the browser's own Tab would start the page again: it runs from the
      // anchor instead.
      anchor.focus({ preventScroll: true });
      close('blur');
      return;
    }
    if (event.key !== 'Escape' || event.isComposing || event.keyCode === 229) return;
    // The panel closes first; a dialog under it stays open.
    event.preventDefault();
    event.stopPropagation();
    close('escape');
  };
  const onFocusOut = (event: FocusEvent) => {
    if (event.relatedTarget !== null && !inside(event.relatedTarget)) close('blur');
  };
  let open = true;
  function close(reason: CloseReason): void {
    if (!open) return;
    open = false;
    window.removeEventListener('resize', position);
    window.removeEventListener('scroll', position, true);
    document.removeEventListener('pointerdown', onPointerDown, true);
    document.removeEventListener('keydown', onKeyDown, true);
    panel.removeEventListener('focusout', onFocusOut);
    if (supportsPopover) {
      try {
        if (panel.matches(':popover-open')) panel.hidePopover();
      } catch {
        // Ignore already-closed popovers.
      }
    }
    panel.remove();
    options.onClose(reason);
  }
  position();
  window.addEventListener('resize', position);
  window.addEventListener('scroll', position, true);
  document.addEventListener('pointerdown', onPointerDown, true);
  document.addEventListener('keydown', onKeyDown, true);
  panel.addEventListener('focusout', onFocusOut);
  return { panel, close };
}
