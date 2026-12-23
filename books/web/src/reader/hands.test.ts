import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { frame } from './frame.ts';
import { hands } from './hands.ts';
import type { Marks } from './marks.ts';
import type { Reader } from './reader.ts';

const closing = new AbortController();
const bars = vi.fn();
const turn = vi.fn();
const pull = vi.fn();
let stage: HTMLElement;

beforeEach(() => {
  const parts = frame();
  ({ stage } = parts);
  document.body.append(parts.root);
  vi.spyOn(stage, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 400, 700));
  vi.spyOn(stage, 'clientWidth', 'get').mockReturnValue(400);
  const reader = { frame: parts, geo: { upright: false }, closed: closing.signal, canTurn: () => true, turn, pull };
  const marks = { held: false, selected: () => null, at: () => null, offerSoon: () => undefined };
  hands(reader as unknown as Reader, marks as unknown as Marks, bars);
});
afterEach(() => vi.clearAllMocks());

const pointer = (type: string, x: number): void => {
  stage.dispatchEvent(new MouseEvent(type, { bubbles: true, clientX: x, clientY: 300 }));
};
const touch = (type: string, x: number): void => {
  const point = { clientX: x, clientY: 300 };
  stage.dispatchEvent(
    Object.assign(new Event(type, { cancelable: true }), { touches: [point], changedTouches: [point] }),
  );
};
const click = (x: number): void => {
  pointer('pointerdown', x);
  pointer('pointerup', x);
};

describe('hands on the page', () => {
  it('turn it with a pull, and with the mouse after that', () => {
    pointer('pointerdown', 300);
    touch('touchmove', 100);
    expect(pull).toHaveBeenCalledWith(-200);
    pointer('pointerup', 100);
    touch('touchend', 100);
    expect(turn.mock.calls).toEqual([[1]]);
    click(390);
    expect(turn.mock.calls).toEqual([[1], [1]]);
    click(200);
    expect(bars).toHaveBeenCalledOnce();
  });
});
