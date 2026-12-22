/** How much of a picture changed, leaving out the parts that move by themselves. */
import pixelmatch from 'pixelmatch';
import type { PictureDifference } from '../src/page-types.ts';

/** pixelmatch's own scale, 0 to 1: high enough for JPEG's noise. */
const THRESHOLD = 0.2;
/** What moved between two shots is left out together with this many pixels around it. */
const AROUND_PX = 6;
/** A picture that moves almost everywhere has too little left to compare. */
const STILL_MIN = 0.1;

interface Pixels {
  readonly data: Uint8ClampedArray;
  readonly width: number;
  readonly height: number;
}

async function decode(jpeg: string): Promise<ImageBitmap> {
  const bytes = Uint8Array.from(atob(jpeg), (character) => character.charCodeAt(0));
  return createImageBitmap(new Blob([bytes], { type: 'image/jpeg' }));
}

/** The picture's pixels on a canvas of the given size, transparent where it does not reach. */
function draw(image: ImageBitmap, width: number, height: number): Pixels {
  const context = new OffscreenCanvas(width, height).getContext('2d', { willReadFrequently: true });
  if (context === null) throw new Error('no canvas');
  context.drawImage(image, 0, 0);
  return context.getImageData(0, 0, width, height);
}

/** One byte for each pixel: 1 where the two pictures differ. */
function difference(a: Pixels, b: Pixels): Uint8Array {
  const { width, height } = a;
  const drawn = new Uint8ClampedArray(width * height * 4);
  pixelmatch(a.data, b.data, drawn, width, height, { threshold: THRESHOLD, diffMask: true });
  return Uint8Array.from({ length: width * height }, (_, i) => Number(drawn[i * 4 + 3] !== 0));
}

/** Widens the marks of a line of `length` pixels, `step` apart, by `AROUND_PX` both ways. */
function widenLine(marks: Uint8Array, start: number, step: number, length: number): void {
  const marked: number[] = [];
  for (let i = 0; i < length; i++) if (marks[start + i * step] === 1) marked.push(i);
  for (const at of marked)
    for (let i = Math.max(0, at - AROUND_PX); i <= Math.min(length - 1, at + AROUND_PX); i++)
      marks[start + i * step] = 1;
}

function widen(marks: Uint8Array, width: number, height: number): Uint8Array {
  const out = marks.slice();
  for (let y = 0; y < height; y++) widenLine(out, y * width, 1, width);
  for (let x = 0; x < width; x++) widenLine(out, x, width, height);
  return out;
}

function count(marks: Uint8Array): number {
  return marks.reduce((sum, mark) => sum + mark, 0);
}

/**
 * Compares the picture as it is now (two shots a moment apart, so that what moves by itself shows) with each of
 * `before`. JPEGs as base64; the answers are percentages of the part that stands still.
 */
export async function compare(now: readonly [string, string], before: readonly string[]): Promise<PictureDifference> {
  const [first, second, ...others] = await Promise.all([...now, ...before].map(decode));
  if (first === undefined || second === undefined) throw new Error('no picture');
  const images = [first, second, ...others];
  const width = Math.max(...images.map((image) => image.width));
  const height = Math.max(...images.map((image) => image.height));
  const shown = draw(first, width, height);
  const moving = widen(difference(shown, draw(second, width, height)), width, height);
  const still = width * height - count(moving);
  const percent = (part: number, whole: number) => Math.round((part / whole) * 1000) / 10;
  if (still < width * height * STILL_MIN) return { moving: 100, differs: others.map(() => 0) };
  const differs = others.map((other) => {
    const marks = difference(shown, draw(other, width, height));
    return percent(count(marks.map((mark, i) => (moving[i] === 1 ? 0 : mark))), still);
  });
  return { moving: percent(width * height - still, width * height), differs };
}
