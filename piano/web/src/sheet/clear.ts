/**
 * A photograph a little out of focus. The lines of its staves are grey there and run into each other, so half of them
 * are not taken for ink. Made clear first, they are found nearly as on a sharp picture.
 */
import { meansOf, type Grey } from './ink.ts';

/** How far around a point its edge is looked at, and how dark and light must differ there. */
const NEAR = 4;
const EDGE = 30;
/** No page of a scan or a program is less steep; one that is blurred by one and a half points is. */
const SHARP = 0.36;
/** A point is taken against those so far around it, half a space on a page, and moved so many times its way from them. */
const REACH = 6;
const MORE = 4;
const ROUNDS = 2;

/** How much of the way from dark to light one point goes, on average over the edges that lie across the page. */
function steepness({ data, w, h }: Grey): number {
  let edges = 0;
  let all = 0;
  for (let x = Math.round(w * 0.1); x < w * 0.9; x += 5)
    for (let y = NEAR + 1; y < h - NEAR - 2; y++) {
      const at = (row: number): number => data[(y + row) * w + x] ?? 0;
      const step = Math.abs(at(1) - at(0));
      if (step < EDGE / 5 || step < Math.abs(at(2) - at(1)) || step <= Math.abs(at(0) - at(-1))) continue;
      let [dark, light] = [255, 0];
      for (let row = -NEAR; row <= NEAR + 1; row++) {
        dark = Math.min(dark, at(row));
        light = Math.max(light, at(row));
      }
      if (light - dark < EDGE) continue;
      edges++;
      all += step / (light - dark);
    }
  return edges === 0 ? 1 : all / edges;
}

/** Every point stands out more from those around it; taken with its neighbours it does so without the paper's grain. */
function sharpened(grey: Grey): Grey {
  const { data, w, h } = grey;
  const mean = meansOf(grey);
  const out = new Uint8Array(data.length);
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) {
      const value = mean(x, y, 1, 1);
      const around = Math.max(mean(x, y, REACH, 1), mean(x, y, 1, REACH));
      out[y * w + x] = Math.max(0, Math.min(255, value + MORE * (value - around)));
    }
  return { data: out, w, h };
}

/** The picture itself when it is sharp; else it is sharpened, twice when once was not enough. */
export function clear(grey: Grey): Grey {
  let clearer = grey;
  for (let round = 0; round < ROUNDS && steepness(clearer) < SHARP; round++) clearer = sharpened(clearer);
  return clearer;
}
