/**
 * Makes ink of a drawn piece of a page: paper becomes clear, ink black, whatever grey the scan has. The page behind it
 * then shows the app's own paper, and a bar can be tinted under its notes.
 */
export interface Tone {
  /** The grey of the paper and of the ink. */
  readonly paper: number;
  readonly ink: number;
  /** Whether the paper is uneven (a photo, an old scan) and is measured place by place. */
  readonly uneven: boolean;
}

export const PRINTED: Tone = { paper: 255, ink: 0, uneven: false };

/** Reads the greys of a page: its paper is the light grey most points have, its ink the middle of the dark ones. */
export function toneOf(data: Uint8Array): Tone {
  const hist = new Float64Array(256);
  let count = 0;
  for (let i = 0; i < data.length; i += 7) {
    const grey = data[i] ?? 0;
    hist[grey] = (hist[grey] ?? 0) + 1;
    count++;
  }
  let paper = 255;
  let most = 0;
  for (let grey = 128; grey < 256; grey++)
    if ((hist[grey] ?? 0) > most) {
      most = hist[grey] ?? 0;
      paper = grey;
    }
  const limit = paper * 0.6;
  let dark = 0;
  for (let grey = 0; grey < limit; grey++) dark += hist[grey] ?? 0;
  let seen = 0;
  let ink = 0;
  while (ink < limit && seen + (hist[ink] ?? 0) < dark * 0.4) seen += hist[ink++] ?? 0;
  let near = 0;
  for (let grey = Math.max(0, paper - 6); grey <= Math.min(255, paper + 6); grey++) near += hist[grey] ?? 0;
  return { paper, ink, uneven: near < count * 0.72 };
}

const CELL = 40;

/** The paper's grey over a grid of cells: the light end of what each cell holds, from its neighbours too. */
function ground(grey: Uint8Array, w: number, h: number, paper: number): (x: number, y: number) => number {
  const cols = Math.ceil(w / CELL) + 1;
  const rows = Math.ceil(h / CELL) + 1;
  const cell = new Float32Array(cols * rows);
  for (let r = 0; r < rows; r++)
    for (let c = 0; c < cols; c++) {
      const hist = new Uint16Array(64);
      let n = 0;
      for (let y = Math.max(0, r * CELL - CELL); y < Math.min(h, r * CELL + CELL); y += 4)
        for (let x = Math.max(0, c * CELL - CELL); x < Math.min(w, c * CELL + CELL); x += 4) {
          const at = (grey[y * w + x] ?? 0) >> 2;
          hist[at] = (hist[at] ?? 0) + 1;
          n++;
        }
      let left = n * 0.25;
      let level = 63;
      while (level > 0 && left > (hist[level] ?? 0)) left -= hist[level--] ?? 0;
      cell[r * cols + c] = n === 0 ? paper : Math.max(paper * 0.55, level * 4 + 2);
    }
  return (x, y) => {
    const c = Math.floor(x / CELL);
    const r = Math.floor(y / CELL);
    const fx = x / CELL - c;
    const fy = y / CELL - r;
    const at = (dr: number, dc: number): number => cell[(r + dr) * cols + c + dc] ?? paper;
    return (at(0, 0) * (1 - fx) + at(0, 1) * fx) * (1 - fy) + (at(1, 0) * (1 - fx) + at(1, 1) * fx) * fy;
  };
}

/** Turns a drawn picture into black ink on nothing, in place. */
export function toInk(image: ImageData, tone: Tone): void {
  const { data, width: w, height: h } = image;
  const grey = new Uint8Array(w * h);
  for (let i = 0; i < grey.length; i++)
    grey[i] = ((data[i * 4] ?? 0) * 77 + (data[i * 4 + 1] ?? 0) * 150 + (data[i * 4 + 2] ?? 0) * 29) >> 8;
  const paperAt = tone.uneven ? ground(grey, w, h, tone.paper) : null;
  const scanned = tone.paper < 250 || tone.ink > 12 || tone.uneven;
  // A scan's paper is never one grey: what is only a little darker than it is dirt, not ink.
  const clear = scanned ? 0.84 : 1;
  const full = scanned ? Math.min(tone.paper * 0.45, tone.ink * 1.25 + 8) : 0;
  let level = tone.paper * clear;
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) {
      const i = y * w + x;
      if (paperAt !== null && (x & 7) === 0) level = paperAt(x, y) * 0.8;
      const alpha = (level - (grey[i] ?? 255)) / Math.max(1, level - full);
      data[i * 4] = 16;
      data[i * 4 + 1] = 18;
      data[i * 4 + 2] = 20;
      data[i * 4 + 3] = alpha <= 0 ? 0 : alpha >= 1 ? 255 : alpha * 255;
    }
}
