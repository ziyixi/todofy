import { useEffect, useState } from 'react';

/**
 * The phone layout (phone.css): at most this wide, Tasks shows the bottom tab bar, the quick add sheet and its
 * dialogs as bottom sheets. The same width already stacked the sidebar and the task dialog's columns.
 */
export const PHONE_QUERY = '(max-width: 760px)';

/** Whether the window is phone-width now. */
export function isPhone(): boolean {
  return typeof window.matchMedia === 'function' && window.matchMedia(PHONE_QUERY).matches;
}

/** Whether the window is phone-width now; follows rotation and resizing. */
export function usePhone(): boolean {
  const [phone, setPhone] = useState(isPhone);
  useEffect(() => {
    if (typeof window.matchMedia !== 'function') return;
    const query = window.matchMedia(PHONE_QUERY);
    const change = () => setPhone(query.matches);
    change();
    query.addEventListener('change', change);
    return () => query.removeEventListener('change', change);
  }, []);
  return phone;
}

/**
 * The height the on-screen keyboard covers at the bottom of the layout viewport, in CSS pixels. iOS keeps fixed
 * elements on the layout viewport, so a sheet pinned to the bottom would sit under the keyboard without it.
 */
export function keyboardInset(layoutHeight: number, visual: { height: number; offsetTop: number }): number {
  return Math.max(0, Math.round(layoutHeight - visual.height - visual.offsetTop));
}

/** Keeps `--keyboard-inset` on the root element while mounted (phone.css lifts the bottom sheets by it). */
export function useKeyboardInset(active: boolean): void {
  useEffect(() => {
    const viewport = window.visualViewport;
    const root = document.documentElement;
    if (!active || !viewport) return;
    const update = () => root.style.setProperty('--keyboard-inset', `${keyboardInset(window.innerHeight, viewport)}px`);
    update();
    viewport.addEventListener('resize', update);
    viewport.addEventListener('scroll', update);
    return () => {
      viewport.removeEventListener('resize', update);
      viewport.removeEventListener('scroll', update);
      root.style.removeProperty('--keyboard-inset');
    };
  }, [active]);
}
