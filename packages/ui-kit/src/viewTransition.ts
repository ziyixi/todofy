/**
 * Progressive SPA view transition helper: runs `update` inside `document.startViewTransition()` when supported and
 * `prefers-reduced-motion: reduce` is not active; otherwise invokes `update()` synchronously with no transition.
 * Pass `flushSync` from `react-dom` as `flush` in React apps so DOM mutations commit inside the snapshot callback.
 */
export function withViewTransition(update: () => void, flush?: (fn: () => void) => void): void {
  const reduced =
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  if (reduced || typeof document === 'undefined' || typeof document.startViewTransition !== 'function') {
    update();
    return;
  }
  const transition = document.startViewTransition(() => {
    if (flush) flush(update);
    else update();
  });
  // Rapid consecutive navigations intentionally skip the in-flight transition; attach rejection handlers on `ready`
  // and `finished` so browsers do not emit unhandledrejection page errors for the expected AbortError.
  transition?.ready?.catch(() => {});
  transition?.finished?.catch(() => {});
}
