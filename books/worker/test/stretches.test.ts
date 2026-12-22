import { describe, expect, it } from 'vitest';
import { lettersIn, merged } from '../src/stretches.ts';

describe('what was read', () => {
  it('joins the stretches that touch or all but touch', () => {
    const spans = merged([
      [500, 900],
      [0, 100],
      [130, 300],
      [250, 480],
    ]);
    expect(spans).toEqual([[0, 900]]);
    expect(
      merged(
        [
          [0, 10],
          [60, 70],
        ],
        40,
      ),
    ).toEqual([
      [0, 10],
      [60, 70],
    ]);
  });

  it('counts a letter read twice in one call once', () => {
    expect(
      lettersIn(
        merged(
          [
            [0, 100],
            [50, 120],
            [200, 210],
          ],
          0,
        ),
      ),
    ).toBe(130);
  });
});
