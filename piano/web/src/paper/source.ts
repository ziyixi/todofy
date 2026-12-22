/** Where a piece's pages come from, a PDF or pictures, drawn at any size without ever enlarging a picture of them. */
import type { Word } from '../numbers.ts';
import type { Grey } from '../sheet/ink.ts';
import type { Box } from '../sheet/systems.ts';

/** Draws on `context` so that the whole page is `width` points wide, moved by `left` and `top`, and turned upright. */
export interface Drawing {
  readonly context: CanvasRenderingContext2D;
  readonly width: number;
  readonly left: number;
  readonly top: number;
  readonly lean: number;
}

export interface Names {
  readonly title: string;
  readonly composer: string;
}

export interface Source {
  readonly count: number;
  /** Height over width. */
  readonly ratio: (page: number) => Promise<number>;
  readonly draw: (page: number, drawing: Drawing) => Promise<void>;
  /** The page's text, where it has any. */
  readonly words: (page: number) => Promise<readonly Word[]>;
  /** What the file says it holds; empty where it says nothing. */
  readonly names: () => Promise<Names>;
  readonly close: () => void;
}

type Matrix = [number, number, number, number, number, number];

/** Turns the page about its middle by its lean, then moves it: the order in which a point of the page goes through it. */
export function matrixOf({ width, left, top, lean }: Omit<Drawing, 'context'>, ratio: number): Matrix {
  const angle = -Math.atan(lean);
  const cos = Math.cos(angle);
  const sin = Math.sin(angle);
  const x = width / 2;
  const y = (width * ratio) / 2;
  return [cos, sin, -sin, cos, x - x * cos + y * sin - left, y - x * sin - y * cos - top];
}

/** Pictures are opened when they are drawn, two at a time: twenty photographs at once are more than an iPad can hold. */
export function pictures(files: readonly Blob[]): Source {
  const open = new Map<number, Promise<ImageBitmap>>();
  const ratios = new Map<number, number>();
  const at = async (page: number): Promise<ImageBitmap> => {
    const known = open.get(page);
    open.delete(page);
    const file = files[page];
    if (file === undefined) throw new Error('no such page');
    const picture = known ?? createImageBitmap(file);
    open.set(page, picture);
    for (const [other, old] of open) {
      if (open.size <= 2) break;
      open.delete(other);
      void old.then(
        (bitmap) => bitmap.close(),
        () => undefined,
      );
    }
    const { width, height } = await picture;
    ratios.set(page, height / width);
    return picture;
  };
  return {
    count: files.length,
    ratio: async (page) => {
      if (!ratios.has(page)) await at(page);
      return ratios.get(page) ?? 1;
    },
    draw: async (page, drawing) => {
      const file = await at(page);
      const ratio = ratios.get(page) ?? 1;
      const { context, width } = drawing;
      context.save();
      context.imageSmoothingQuality = 'high';
      context.setTransform(...matrixOf(drawing, ratio));
      context.drawImage(file, 0, 0, width, width * ratio);
      context.restore();
    },
    words: () => Promise.resolve([]),
    names: () => Promise.resolve({ title: '', composer: '' }),
    close: () => {
      for (const picture of open.values())
        void picture.then(
          (bitmap) => bitmap.close(),
          () => undefined,
        );
      open.clear();
    },
  };
}

export function blank(width: number, height: number): CanvasRenderingContext2D {
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(width));
  canvas.height = Math.max(1, Math.round(height));
  const context = canvas.getContext('2d', { willReadFrequently: true });
  if (context === null) throw new Error('no canvas');
  context.fillStyle = '#fff';
  context.fillRect(0, 0, canvas.width, canvas.height);
  return context;
}

/** A whole page in greys, for reading it. */
export async function greyOf(source: Source, page: number, width: number, lean: number): Promise<Grey> {
  const ratio = await source.ratio(page);
  const context = blank(width, width * ratio);
  await source.draw(page, { context, width, left: 0, top: 0, lean });
  const { width: w, height: h } = context.canvas;
  const { data } = context.getImageData(0, 0, w, h);
  const grey = new Uint8Array(w * h);
  for (let i = 0; i < grey.length; i++)
    grey[i] = ((data[i * 4] ?? 0) * 77 + (data[i * 4 + 1] ?? 0) * 150 + (data[i * 4 + 2] ?? 0) * 29) >> 8;
  context.canvas.width = 0;
  return { data: grey, w, h };
}

/** A part of a page (`box` in shares of its width), drawn with the page `width` points wide. */
export async function partOf(
  source: Source,
  page: number,
  part: { readonly box: Box; readonly width: number; readonly lean: number },
): Promise<CanvasRenderingContext2D> {
  const { box, width, lean } = part;
  const context = blank((box.right - box.left) * width, (box.bottom - box.top) * width);
  await source.draw(page, { context, width, left: box.left * width, top: box.top * width, lean });
  return context;
}
