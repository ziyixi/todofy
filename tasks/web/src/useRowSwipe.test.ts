import { act, renderHook } from '@testing-library/react';
import type { MouseEvent, PointerEvent } from 'react';
import { expect, it, vi } from 'vitest';
import { SWIPE_ACT, useRowSwipe } from './useRowSwipe';

function pointer(x: number, y: number, pointerType = 'touch'): PointerEvent<HTMLElement> {
  const row = document.createElement('div');
  return {
    clientX: x,
    clientY: y,
    pointerId: 1,
    pointerType,
    isPrimary: true,
    target: row,
    currentTarget: { offsetHeight: 48 },
  } as unknown as PointerEvent<HTMLElement>;
}

/** A click to capture, with the spy its preventDefault calls. */
function click() {
  const preventDefault = vi.fn();
  const event = { preventDefault, stopPropagation: vi.fn() } as unknown as MouseEvent<HTMLElement>;
  return { event, preventDefault };
}

it('a sideways touch swipe past the threshold acts once and swallows its click', () => {
  const onSwipe = vi.fn();
  const { result } = renderHook(() => useRowSwipe(true, onSwipe));
  act(() => result.current.handlers.onPointerDown(pointer(100, 200)));
  act(() => result.current.handlers.onPointerMove(pointer(160, 204)));
  expect(result.current.side).toBe('complete');
  expect(result.current.ready).toBe(false);
  act(() => result.current.handlers.onPointerMove(pointer(100 + SWIPE_ACT + 5, 204)));
  expect(result.current.ready).toBe(true);
  expect(result.current.height).toBe(48);
  act(() => result.current.handlers.onPointerUp(pointer(100 + SWIPE_ACT + 5, 204)));
  expect(onSwipe).toHaveBeenCalledExactlyOnceWith('complete', 100 + SWIPE_ACT + 5, 204);
  expect(result.current.offset).toBe(0);
  const swallowed = click();
  result.current.handlers.onClickCapture(swallowed.event);
  expect(swallowed.preventDefault).toHaveBeenCalled();
  // Only that one click.
  const next = click();
  result.current.handlers.onClickCapture(next.event);
  expect(next.preventDefault).not.toHaveBeenCalled();
});

it('a left swipe schedules; a short or vertical move, a mouse or a disabled row does nothing', () => {
  const onSwipe = vi.fn();
  const { result, rerender } = renderHook(({ enabled }) => useRowSwipe(enabled, onSwipe), {
    initialProps: { enabled: true },
  });
  act(() => result.current.handlers.onPointerDown(pointer(200, 200)));
  act(() => result.current.handlers.onPointerMove(pointer(100, 200)));
  act(() => result.current.handlers.onPointerUp(pointer(100, 200)));
  expect(onSwipe).toHaveBeenLastCalledWith('schedule', 100, 200);
  onSwipe.mockClear();

  // Short: springs back.
  act(() => result.current.handlers.onPointerDown(pointer(200, 200)));
  act(() => result.current.handlers.onPointerMove(pointer(240, 200)));
  act(() => result.current.handlers.onPointerUp(pointer(240, 200)));
  // Vertical first: scrolling keeps the gesture.
  act(() => result.current.handlers.onPointerDown(pointer(200, 200)));
  act(() => result.current.handlers.onPointerMove(pointer(205, 230)));
  act(() => result.current.handlers.onPointerMove(pointer(320, 230)));
  expect(result.current.offset).toBe(0);
  act(() => result.current.handlers.onPointerUp(pointer(320, 230)));
  // A mouse never swipes.
  act(() => result.current.handlers.onPointerDown(pointer(200, 200, 'mouse')));
  act(() => result.current.handlers.onPointerMove(pointer(320, 200, 'mouse')));
  act(() => result.current.handlers.onPointerUp(pointer(320, 200, 'mouse')));
  rerender({ enabled: false });
  act(() => result.current.handlers.onPointerDown(pointer(200, 200)));
  act(() => result.current.handlers.onPointerMove(pointer(320, 200)));
  act(() => result.current.handlers.onPointerUp(pointer(320, 200)));
  expect(onSwipe).not.toHaveBeenCalled();
});
