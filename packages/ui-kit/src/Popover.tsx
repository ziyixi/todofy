import {
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useRef,
  type HTMLAttributes,
  type ReactNode,
  type RefObject,
} from 'react';
import { createPortal } from 'react-dom';
import { tabLeaves } from './keys.ts';
import { place, type Rect } from './place.ts';

export type Anchor = RefObject<HTMLElement | null> | Rect;

/** Why a popover closes: Escape (focus goes back to the trigger), a press outside, or focus leaving it. */
export type CloseReason = 'escape' | 'outside' | 'blur';

function anchorRect(anchor: Anchor): Rect | null {
  if ('current' in anchor) return anchor.current?.getBoundingClientRect() ?? null;
  return anchor;
}

function inAnchor(anchor: Anchor, node: Node | null): boolean {
  return node !== null && 'current' in anchor && anchor.current?.contains(node) === true;
}

export interface PopoverProps extends Omit<HTMLAttributes<HTMLDivElement>, 'children'> {
  open: boolean;
  /** The element it hangs from (its trigger), or a point (a right click). */
  anchor: Anchor;
  onClose: (reason: CloseReason) => void;
  align?: 'start' | 'end';
  children: ReactNode;
}

/**
 * A frosted-glass panel floating beside its anchor, above everything (a portal into <body>, or into the open dialog
 * the anchor sits in): the frame of the kit's menus, selects and date panels. It flips above the anchor when there is
 * more room there and stays 8 px inside the window. Escape, a press outside and focus leaving it close it; Tab past its
 * last stop goes on from the trigger, as if the panel were not there.
 */
export function Popover({ open, anchor, onClose, align = 'start', children, className, style, ...rest }: PopoverProps) {
  const panel = useRef<HTMLDivElement>(null);
  const close = useEffectEvent((reason: CloseReason) => onClose(reason));

  useLayoutEffect(() => {
    const node = panel.current;
    if (!open || !node) return;
    // Promote to the browser's Top Layer when supported (falls back cleanly to fixed z-index in older engines/jsdom).
    const supportsPopover = typeof node.showPopover === 'function';
    if (supportsPopover) {
      node.setAttribute('popover', 'manual');
      try {
        if (!node.matches(':popover-open')) node.showPopover();
      } catch {
        // Ignore disconnected or non-rendered test nodes.
      }
    }
    const position = () => {
      const rect = anchorRect(anchor);
      if (!rect) return;
      node.style.maxHeight = '';
      const at = place(
        rect,
        { width: node.offsetWidth, height: node.scrollHeight },
        { width: window.innerWidth, height: window.innerHeight },
        align,
      );
      node.style.left = `${String(at.left)}px`;
      node.style.top = `${String(at.top)}px`;
      if (at.maxHeight !== undefined) node.style.maxHeight = `${String(at.maxHeight)}px`;
      node.dataset['side'] = at.side;
    };
    position();
    window.addEventListener('resize', position);
    window.addEventListener('scroll', position, true);
    return () => {
      window.removeEventListener('resize', position);
      window.removeEventListener('scroll', position, true);
      if (supportsPopover) {
        try {
          if (node.matches(':popover-open')) node.hidePopover();
        } catch {
          // Ignore already-disconnected nodes on unmount.
        }
      }
    };
  }, [open, anchor, align]);

  useEffect(() => {
    const node = panel.current;
    if (!open || !node) return;
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (target && (node.contains(target) || inAnchor(anchor, target))) return;
      close('outside');
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Tab' && tabLeaves(node, event.shiftKey)) {
        // The panel is the last thing in the page, so the browser's own Tab would start the page again: it runs from
        // the trigger instead.
        if ('current' in anchor) anchor.current?.focus({ preventScroll: true });
        close('blur');
        return;
      }
      if (event.key !== 'Escape' || event.isComposing || event.keyCode === 229) return;
      // The popover closes first; a dialog under it stays open.
      event.preventDefault();
      event.stopPropagation();
      close('escape');
    };
    const onFocusOut = (event: FocusEvent) => {
      const next = event.relatedTarget as Node | null;
      if (next && !node.contains(next) && !inAnchor(anchor, next)) close('blur');
    };
    document.addEventListener('pointerdown', onPointerDown, true);
    document.addEventListener('keydown', onKeyDown, true);
    node.addEventListener('focusout', onFocusOut);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown, true);
      document.removeEventListener('keydown', onKeyDown, true);
      node.removeEventListener('focusout', onFocusOut);
    };
  }, [open, anchor]);

  if (!open) return null;
  // Inside a modal <dialog> the panel must live in the dialog's top layer, or the dialog's backdrop covers it.
  const host = ('current' in anchor ? anchor.current?.closest('dialog[open]') : null) ?? document.body;
  return createPortal(
    <div
      {...rest}
      ref={panel}
      className={className ? `pc-pop ${className}` : 'pc-pop'}
      style={{ left: 0, top: 0, ...style }}
    >
      {children}
    </div>,
    host,
  );
}
