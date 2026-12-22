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

/** Sums over rectangles from the top left corner, one row and column larger than the page. */
function sums({ data, w, h }: Grey): Float64Array {
  const total = new Float64Array((w + 1) * (h + 1));
  for (let y = 0; y < h; y++) {
    let row = 0;
    for (let x = 0; x < w; x++) {
      row += data[y * w + x] ?? 0;
      total[(y + 1) * (w + 1) + x + 1] = (total[y * (w + 1) + x + 1] ?? 0) + row;
    }
  }
  return total;
}

/** Ink is what is clearly darker than the paper around it, so a shaded scan keeps its thin lines. */
export function inkOf(grey: Grey): Ink {
  const { data, w, h } = grey;
  const at = parting(data);
  const total = sums(grey);
  const reach = Math.max(12, Math.round(w / 45));
  const on = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) {
    const top = Math.max(0, y - reach) * (w + 1);
    const bottom = Math.min(h, y + reach + 1) * (w + 1);
    const rows = (bottom - top) / (w + 1);
    for (let x = 0; x < w; x++) {
      const value = data[y * w + x] ?? 255;
      if (value > 235) continue;
      const left = Math.max(0, x - reach);
      const right = Math.min(w, x + reach + 1);
      const inside =
        (total[bottom + right] ?? 0) -
        (total[top + right] ?? 0) -
        (total[bottom + left] ?? 0) +
        (total[top + left] ?? 0);
      const mean = inside / ((right - left) * rows);
      if (value < at * 0.6 || (value < mean * 0.86 && value < at + 60)) on[y * w + x] = 1;
    }
  }
  return { on, w, h };
}
