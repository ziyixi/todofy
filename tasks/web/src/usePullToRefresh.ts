import { useEffect, useLayoutEffect, useRef, useState } from 'react';

/** How far the indicator must come down before a release refreshes. */
export const PULL_ACT = 64;
const PULL_MAX = 96;
/** Downward travel that claims the gesture; a mostly sideways move stays a row swipe. */
const PULL_START = 10;
/** The refresh indicator stays at least this long, so a fast reply still reads as a refresh. */
const MIN_SPIN_MS = 450;

/** The indicator follows the finger at half speed, up to PULL_MAX. */
export function pullOffset(dy: number): number {
  return dy <= 0 ? 0 : Math.min(PULL_MAX, Math.round(dy / 2));
}

/** Where a pull may start: not over a dialog, a sheet, the tab bar, or a control that drags. */
function pullable(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return false;
  return !target.closest(
    'dialog, .sidebar, .phone-tabs, .phone-add, .drag-handle, .child-drag, input, textarea, select',
  );
}

export type PullState = { offset: number; refreshing: boolean };

// feature: phone.pull-refresh
/**
 * Pull to refresh for the installed app, which has no browser reload: at the top of the page, a finger pulled down
 * past PULL_ACT and released calls `refresh`, and the indicator spins until it settles. Touch events are read, not
 * pointer events: the page's own vertical pan cancels a pointer, and phone.css turns off the root's bounce so the pull
 * shows instead. Off when `enabled` is false (wider windows keep their refresh buttons).
 */
export function usePullToRefresh(enabled: boolean, refresh: () => Promise<unknown>): PullState {
  const [offset, setOffset] = useState(0);
  const [refreshing, setRefreshing] = useState(false);
  const latest = useRef(refresh);
  useLayoutEffect(() => {
    latest.current = refresh;
  });
  useEffect(() => {
    if (!enabled) return;
    let start: { x: number; y: number } | null = null;
    let claimed = false;
    let current = 0;
    let busy = false;
    const reset = () => {
      start = null;
      claimed = false;
      current = 0;
      setOffset(0);
    };
    const down = (event: TouchEvent) => {
      const touch = event.touches[0];
      if (busy || event.touches.length !== 1 || !touch || window.scrollY > 0 || !pullable(event.target)) return;
      start = { x: touch.clientX, y: touch.clientY };
      claimed = false;
    };
    const move = (event: TouchEvent) => {
      const touch = event.touches[0];
      if (!start || !touch) return;
      const dx = touch.clientX - start.x;
      const dy = touch.clientY - start.y;
      if (!claimed) {
        // Upward, sideways, or a page that scrolled meanwhile: not a pull.
        const sideways = Math.abs(dx) > PULL_START && Math.abs(dx) > Math.abs(dy);
        if (window.scrollY > 0 || dy < -PULL_START || sideways) {
          start = null;
          return;
        }
        if (dy < PULL_START || Math.abs(dx) > dy) return;
        claimed = true;
      }
      current = pullOffset(dy - PULL_START);
      setOffset(current);
    };
    const up = () => {
      const acted = claimed && current >= PULL_ACT;
      reset();
      if (!acted) return;
      busy = true;
      setRefreshing(true);
      const started = Date.now();
      void Promise.resolve()
        .then(() => latest.current())
        .catch(() => {})
        .then(() => new Promise((resolve) => setTimeout(resolve, Math.max(0, MIN_SPIN_MS - (Date.now() - started)))))
        .then(() => {
          busy = false;
          setRefreshing(false);
        });
    };
    // Capture: a row's own touch handling may stop the event before it would bubble to the window.
    const options = { passive: true, capture: true };
    window.addEventListener('touchstart', down, options);
    window.addEventListener('touchmove', move, options);
    window.addEventListener('touchend', up, options);
    window.addEventListener('touchcancel', reset, options);
    return () => {
      window.removeEventListener('touchstart', down, options);
      window.removeEventListener('touchmove', move, options);
      window.removeEventListener('touchend', up, options);
      window.removeEventListener('touchcancel', reset, options);
    };
  }, [enabled]);
  return { offset, refreshing };
}
