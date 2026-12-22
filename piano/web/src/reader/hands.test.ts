import { button } from '@ziyixi/ui-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { panelAt } from './bars.ts';
import { listen } from './hands.ts';

const said: string[] = [];
let stage: HTMLElement;

beforeEach(() => {
  vi.useFakeTimers();
  vi.advanceTimersByTime(5000);
  said.length = 0;
  stage = document.createElement('div');
  Object.assign(stage, { setPointerCapture: () => undefined });
  document.body.replaceChildren(stage);
  listen(stage, {
    turn: (by) => said.push(`turn ${String(by)}`),
    middle: () => said.push('middle'),
    hold: () => said.push('hold'),
    choose: () => false,
    pen: ({ clientX }, phase) => said.push(`${phase} ${String(clientX)}`),
    size: (by) => said.push(`size ${String(by)}`),
  });
});

const point = (type: string, x: number, pointerType = 'pen'): boolean =>
  stage.dispatchEvent(
    new PointerEvent(`pointer${type}`, { bubbles: true, isPrimary: true, clientX: x, buttons: 1, pointerType }),
  );
/** Two touches so far apart, as Safari tells of them. */
const touches = (apart: number): boolean =>
  stage.dispatchEvent(
    Object.assign(new Event('touchmove', { cancelable: true }), {
      touches: [0, apart].map((clientX) => ({ clientX, clientY: 0 })),
    }),
  );

describe('the pencil', () => {
  it('ends the line the system takes away where it was last seen', () => {
    point('down', 10);
    point('move', 20);
    point('cancel', 0);
    point('up', 30);
    expect(said).toEqual(['down 10', 'move 20', 'cancel 20']);
  });

  it('writes on when the system takes the hand beside it away', () => {
    point('down', 10);
    point('cancel', 300, 'touch');
    point('move', 20);
    point('up', 20);
    expect(said).toEqual(['down 10', 'move 20', 'up 20']);
  });

  it('does not make the score larger with the hand beside it', () => {
    point('down', 10);
    touches(100);
    touches(200);
    point('up', 10);
    expect(said).toEqual(['down 10', 'up 10']);
    vi.advanceTimersByTime(1000);
    touches(100);
    touches(200);
    expect(said.at(-1)).toBe('size 1');
  });

  it('writes nothing with the press that closes a panel', () => {
    const anchor = button('大小', () => undefined);
    document.body.append(anchor);
    panelAt(anchor, '谱子的大小', ['一行']);
    point('down', 10);
    vi.advanceTimersByTime(10);
    point('move', 20);
    point('up', 20);
    expect([document.querySelector('.pc-pop'), said]).toEqual([null, []]);
  });
});
