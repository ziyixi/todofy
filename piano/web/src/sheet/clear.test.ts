import { expect, it } from 'vitest';
import { Page } from '../test/page.ts';
import { analyse } from './analyse.ts';
import { clear } from './clear.ts';
import { meansOf, type Grey } from './ink.ts';

/** Three systems for the piano, three bars in each. */
function drawn(): Page {
  const page = new Page(1200);
  for (let k = 0; k < 3; k++) {
    const lines = page.grand(130 + 340 * k);
    [380, 700, lines.right - 2].forEach((x, bar) => {
      page.notes(lines, [150, 400, 720][bar] ?? 0, x);
      page.bar(x, lines);
    });
  }
  return page;
}

/** Out of focus: every point is spread over those around it, and again. */
function blurred(grey: Grey, times: number): Grey {
  let { data } = grey;
  for (let k = 0; k < times; k++) {
    const mean = meansOf({ ...grey, data });
    data = data.map((_, at) => mean(at % grey.w, Math.floor(at / grey.w), 2, 2));
  }
  return { ...grey, data };
}

const seen = (grey: Grey): number[][] =>
  analyse(grey).systems.map(({ staves, cuts, clefs = [] }) => [staves.length, cuts.length, clefs.length]);

it('finds on a photograph out of focus what a sharp one shows', { timeout: 60_000 }, () => {
  const { grey } = drawn();
  const sharp = seen(grey);
  expect(sharp).toHaveLength(3);
  for (const times of [1, 3, 5]) expect(seen(blurred(grey, times))).toEqual(sharp);
});

it('leaves a sharp page and an empty one as they are', () => {
  for (const page of [drawn(), new Page()]) expect(clear(page.grey)).toEqual(page.grey);
  expect(clear(blurred(drawn().grey, 3))).not.toEqual(blurred(drawn().grey, 3));
});
