import { cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { RETURN_REFRESH_MS, useReturnRefresh } from './useReturnRefresh';

let visibility: DocumentVisibilityState = 'visible';
beforeEach(() => {
  vi.useFakeTimers();
  visibility = 'visible';
  vi.spyOn(document, 'visibilityState', 'get').mockImplementation(() => visibility);
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});
function show(state: DocumentVisibilityState) {
  visibility = state;
  document.dispatchEvent(new Event('visibilitychange'));
}

it('refreshes on reconnect and a short return after a failed read', () => {
  const refresh = vi.fn();
  const hook = renderHook(() => useReturnRefresh(refresh, { failed: true }));
  window.dispatchEvent(new Event('online'));
  expect(refresh).toHaveBeenCalledOnce();
  show('hidden');
  vi.advanceTimersByTime(500);
  show('visible');
  expect(refresh).toHaveBeenCalledTimes(2);
  hook.unmount();
  window.dispatchEvent(new Event('online'));
  expect(refresh).toHaveBeenCalledTimes(2);
});

it('checks an unreachable start only while visible and stops after recovery', () => {
  const refresh = vi.fn();
  const hook = renderHook((offlineStart: boolean) => useReturnRefresh(refresh, { offlineStart }), {
    initialProps: true,
  });
  vi.advanceTimersByTime(RETURN_REFRESH_MS);
  expect(refresh).toHaveBeenCalledOnce();
  show('hidden');
  vi.advanceTimersByTime(RETURN_REFRESH_MS);
  expect(refresh).toHaveBeenCalledOnce();
  show('visible');
  expect(refresh).toHaveBeenCalledTimes(2);
  hook.rerender(false);
  vi.advanceTimersByTime(RETURN_REFRESH_MS * 2);
  expect(refresh).toHaveBeenCalledTimes(2);
});

it('refreshes on focus when the account day changes, just once', () => {
  vi.setSystemTime(new Date('2026-12-01T07:59:58Z'));
  const refresh = vi.fn();
  renderHook(() => useReturnRefresh(refresh, { timeZone: 'America/Los_Angeles' }));
  window.dispatchEvent(new Event('focus'));
  expect(refresh).not.toHaveBeenCalled();
  vi.advanceTimersByTime(3000);
  window.dispatchEvent(new Event('focus'));
  window.dispatchEvent(new Event('focus'));
  expect(refresh).toHaveBeenCalledOnce();
});

it('refreshes a window left open over midnight within a minute, just once', () => {
  vi.setSystemTime(new Date('2026-12-01T07:58:30Z'));
  const refresh = vi.fn();
  const hook = renderHook(() => useReturnRefresh(refresh, { timeZone: 'America/Los_Angeles' }));
  vi.advanceTimersByTime(RETURN_REFRESH_MS);
  expect(refresh).not.toHaveBeenCalled();
  vi.advanceTimersByTime(RETURN_REFRESH_MS * 5);
  expect(refresh).toHaveBeenCalledOnce();
  hook.unmount();
  vi.advanceTimersByTime(24 * 60 * RETURN_REFRESH_MS);
  expect(refresh).toHaveBeenCalledOnce();
});

it('counts focus and visibility at midnight as one return', () => {
  vi.setSystemTime(new Date('2026-12-01T07:59:58Z'));
  const refresh = vi.fn();
  renderHook(() => useReturnRefresh(refresh, { timeZone: 'America/Los_Angeles' }));
  show('hidden');
  vi.advanceTimersByTime(RETURN_REFRESH_MS);
  visibility = 'visible';
  window.dispatchEvent(new Event('focus'));
  show('visible');
  expect(refresh).toHaveBeenCalledOnce();
});

it('refreshes after a minute hidden, but not after a short switch away', () => {
  const refresh = vi.fn();
  renderHook(() => useReturnRefresh(refresh));
  show('hidden');
  vi.advanceTimersByTime(RETURN_REFRESH_MS - 1_000);
  show('visible');
  expect(refresh).not.toHaveBeenCalled();
  show('hidden');
  vi.advanceTimersByTime(RETURN_REFRESH_MS);
  show('visible');
  expect(refresh).toHaveBeenCalledOnce();
  show('visible');
  expect(refresh).toHaveBeenCalledOnce();
});
