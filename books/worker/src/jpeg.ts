/** The size of the picture a scanned page comes as: the model says in its pixels where a piece of the page stands. */

export interface Size {
  readonly width: number;
  readonly height: number;
}

/** The markers of a frame's head: C4, C8 and CC between them are something else. */
const FRAMES: ReadonlySet<number> = new Set([0, 1, 2, 3, 5, 6, 7, 9, 10, 11, 13, 14, 15].map((n) => 0xc0 + n));

/** The size a JPEG says it has, in the head of its frame; undefined for any other file. */
export function sizeOf(file: Uint8Array): Size | undefined {
  const view = new DataView(file.buffer, file.byteOffset, file.byteLength);
  if (file.length < 4 || view.getUint16(0) !== 0xffd8) return undefined;
  // Each segment is a marker of two bytes and its length, which counts itself.
  for (let at = 2; at + 9 <= file.length && view.getUint8(at) === 0xff; at += 2 + view.getUint16(at + 2))
    if (FRAMES.has(view.getUint8(at + 1))) {
      const [height, width] = [view.getUint16(at + 5), view.getUint16(at + 7)];
      return width > 0 && height > 0 ? { width, height } : undefined;
    }
  return undefined;
}
