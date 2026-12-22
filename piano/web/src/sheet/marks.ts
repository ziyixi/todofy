/** The separate pieces of ink of a page (a note, a letter, a slur, or a whole system with its staves) and their boxes. */
import type { Ink } from './ink.ts';

export interface Box {
  readonly left: number;
  readonly top: number;
  readonly right: number;
  readonly bottom: number;
}

export const wide = (box: Box): number => box.right - box.left;
export const tall = (box: Box): number => box.bottom - box.top;
export const meet = (a: Box, b: Box): boolean =>
  a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;
/** Whether a box lies in another one, `play` over its edges at most. */
export const within = (a: Box, b: Box, play: number): boolean =>
  a.left > b.left - play && a.right < b.right + play && a.top > b.top - play && a.bottom < b.bottom + play;
export const around = (a: Box, b: Box): Box => ({
  left: Math.min(a.left, b.left),
  top: Math.min(a.top, b.top),
  right: Math.max(a.right, b.right),
  bottom: Math.max(a.bottom, b.bottom),
});
/** Clear rows between two boxes, 0 when they share some. */
export const between = (a: Box, b: Box): number => Math.max(0, a.top - b.bottom, b.top - a.bottom);

export interface Mark extends Box {
  readonly points: number;
}

interface Growing {
  left: number;
  top: number;
  right: number;
  bottom: number;
  points: number;
}

/** Runs of ink of neighbouring rows that touch, also at a corner, are one piece. */
export function marksOf({ on, w, h }: Ink): Mark[] {
  const parent: number[] = [];
  const boxes: Growing[] = [];
  const root = (index: number): number => {
    let at = index;
    while (parent[at] !== at) {
      const up = parent[at] ?? at;
      parent[at] = parent[up] ?? up;
      at = parent[at] ?? at;
    }
    return at;
  };
  let above: { from: number; to: number; id: number }[] = [];
  for (let y = 0; y < h; y++) {
    const here: typeof above = [];
    let x = 0;
    let first = 0;
    while (x < w) {
      if (on[y * w + x] === 0) {
        x++;
        continue;
      }
      const from = x;
      while (x < w && on[y * w + x] === 1) x++;
      let id = -1;
      while (first < above.length && (above[first]?.to ?? 0) < from) first++;
      for (let k = first; k < above.length; k++) {
        const run = above[k];
        if (run === undefined || run.from > x) break;
        const other = root(run.id);
        if (id === -1) id = other;
        else if (id !== other) parent[Math.max(id, other)] = id = Math.min(id, other);
      }
      if (id === -1) {
        id = parent.length;
        parent.push(id);
        boxes.push({ left: from, top: y, right: x, bottom: y + 1, points: 0 });
      }
      const box = boxes[id];
      if (box !== undefined) {
        box.left = Math.min(box.left, from);
        box.right = Math.max(box.right, x);
        box.bottom = y + 1;
        box.points += x - from;
      }
      here.push({ from, to: x, id });
    }
    above = here;
  }
  boxes.forEach((box, index) => {
    const to = boxes[root(index)];
    if (to === undefined || to === box) return;
    to.left = Math.min(to.left, box.left);
    to.top = Math.min(to.top, box.top);
    to.right = Math.max(to.right, box.right);
    to.bottom = Math.max(to.bottom, box.bottom);
    to.points += box.points;
  });
  return boxes.filter((_, index) => root(index) === index);
}
