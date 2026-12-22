import { describe, expect, it } from 'vitest';
import { matrixOf, widthInFile, type Pose } from './source.ts';

/** Where a corner of a page twice as wide as high comes to lie, drawn 100 points wide when it is upright. */
function cornerAt(pose: Pose, right: number, low: number): number[] {
  const place = { width: 100, left: 0, top: 0, pose };
  const [a, b, c, d, e, f] = matrixOf(place, 0.5);
  const x = right * widthInFile(place, 0.5);
  const y = low * widthInFile(place, 0.5) * 0.5;
  return [a * x + c * y + e, b * x + d * y + f].map((value) => Math.round(value) + 0);
}

describe('setting a page upright', () => {
  it('leaves one that stands as it is', () => {
    expect(cornerAt({ lean: 0 }, 0, 0)).toEqual([0, 0]);
    expect(cornerAt({ lean: 0 }, 1, 1)).toEqual([100, 50]);
  });
  it('turns one that lies on its side about its middle, and it is as high then as it was wide', () => {
    expect(cornerAt({ lean: 0, turn: 1 }, 0, 0)).toEqual([100, 0]);
    expect(cornerAt({ lean: 0, turn: 1 }, 1, 1)).toEqual([0, 200]);
    expect(cornerAt({ lean: 0, turn: 3 }, 0, 0)).toEqual([0, 200]);
    expect(cornerAt({ lean: 0, turn: 3 }, 1, 0)).toEqual([0, 0]);
  });
  it('turns one that lies on its head', () => {
    expect(cornerAt({ lean: 0, turn: 2 }, 0, 0)).toEqual([100, 50]);
  });
});
