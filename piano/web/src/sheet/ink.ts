/** A page as black and white: which points are ink, whether it was engraved by a program or scanned from paper. */

/** A grey picture, a byte a point, 0 black. */
export interface Grey {
  readonly data: Uint8Array;
  readonly w: number;
  readonly h: number;
}

/** The ink of a page, 1 where there is some. */
export interface Ink {
  readonly on: Uint8Array;
  readonly w: number;
  readonly h: number;
}

/** Otsu's threshold: the grey that parts a page best into paper and ink. */
function parting(data: Uint8Array): number {
  const hist = new Float64Array(256);
  for (let i = 0; i < data.length; i += 3) hist[data[i] ?? 0] = (hist[data[i] ?? 0] ?? 0) + 1;
  let sum = 0;
  let count = 0;
  hist.forEach((n, grey) => {
    sum += grey * n;
    count += n;
  });
  let below = 0;
  let dark = 0;
  let best = { spread: 0, at: 128 };
  for (let grey = 0; grey < 256; grey++) {
    const n = hist[grey] ?? 0;
    dark += n;
    below += grey * n;
    const light = count - dark;
    if (dark === 0 || light === 0) continue;
    const spread = dark * light * (below / dark - (sum - below) / light) ** 2;
    if (spread > best.spread) best = { spread, at: grey };
  }
  return best.at;
}

/** Sums over rectangles from the top left corner, one row and column larger than the page: 16 million points fit in. */
export function sums({ data, w, h }: Grey): Uint32Array {
  const total = new Uint32Array((w + 1) * (h + 1));
  for (let y = 0; y < h; y++) {
    let row = 0;
    for (let x = 0; x < w; x++) {
      row += data[y * w + x] ?? 0;
      total[(y + 1) * (w + 1) + x + 1] = (total[y * (w + 1) + x + 1] ?? 0) + row;
    }
  }
  return total;
}

/** The mean grey of the points around one, as far as `across` to its sides and `down` over and under it. */
export function meansOf(grey: Grey): (x: number, y: number, across: number, down: number) => number {
  const { w, h } = grey;
  const total = sums(grey);
  return (x, y, across, down) => {
    const [left, right] = [Math.max(0, x - across), Math.min(w, x + across + 1)];
    const [top, bottom] = [Math.max(0, y - down), Math.min(h, y + down + 1)];
    const at = (column: number, row: number): number => total[row * (w + 1) + column] ?? 0;
    const inside = at(right, bottom) - at(right, top) - at(left, bottom) + at(left, top);
    return inside / ((right - left) * (bottom - top));
  };
}

/** Ink is what is clearly darker than the paper around it, so a shaded scan keeps its thin lines. */
export function inkOf(grey: Grey): Ink {
  const { data, w, h } = grey;
  const at = parting(data);
  const mean = meansOf(grey);
  const reach = Math.max(12, Math.round(w / 45));
  const on = new Uint8Array(w * h);
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) {
      const value = data[y * w + x] ?? 255;
      if (value > 235 || value >= at + 60) continue;
      // What is this dark is ink on any paper: most of it, so that few points need their neighbours looked at.
      if (value < at * 0.6 || value < mean(x, y, reach, reach) * 0.86) on[y * w + x] = 1;
    }
  return { on, w, h };
}
