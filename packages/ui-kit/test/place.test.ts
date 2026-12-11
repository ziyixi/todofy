import { describe, expect, it } from 'vitest';
import { MARGIN, GAP, place, pointRect } from '../src/place.ts';

const viewport = { width: 1000, height: 800 };

describe('place', () => {
  it('hangs a panel under its anchor, aligned to its start', () => {
    const at = place({ left: 100, top: 100, width: 80, height: 30 }, { width: 200, height: 150 }, viewport);
    expect(at).toEqual({ left: 100, top: 130 + GAP, side: 'below' });
  });

  it('aligns to the anchor end on request', () => {
    const at = place({ left: 500, top: 100, width: 30, height: 30 }, { width: 200, height: 150 }, viewport, 'end');
    expect(at.left).toBe(330);
  });

  it('flips above when below does not fit and above has more room', () => {
    const at = place({ left: 100, top: 700, width: 80, height: 30 }, { width: 200, height: 300 }, viewport);
    expect(at.side).toBe('above');
    expect(at.top).toBe(700 - GAP - 300);
  });

  it('keeps 8 px inside the window on both sides', () => {
    const right = place({ left: 950, top: 10, width: 40, height: 20 }, { width: 200, height: 100 }, viewport);
    expect(right.left).toBe(viewport.width - MARGIN - 200);
    const left = place({ left: -50, top: 10, width: 40, height: 20 }, { width: 200, height: 100 }, viewport, 'end');
    expect(left.left).toBe(MARGIN);
  });

  it('caps the height to the larger side when the panel fits neither', () => {
    const at = place({ left: 0, top: 380, width: 40, height: 40 }, { width: 200, height: 1200 }, viewport);
    expect(at.side).toBe('below');
    expect(at.maxHeight).toBe(800 - 420 - GAP - MARGIN);
  });

  it('turns a point into a zero-size anchor', () => {
    expect(pointRect(12, 34)).toEqual({ left: 12, top: 34, width: 0, height: 0 });
  });
});
