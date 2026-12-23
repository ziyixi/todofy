/** The pixel dimensions the converter put in a scanned page's JPEG frame. */
export interface Size {
  readonly width: number;
  readonly height: number;
}

// Start-of-frame markers run from C0 to CF, except for C4, C8 and CC.
const FRAMES = new Set([0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf]);

/** Skip whole segments, including any thumbnail in the metadata. Stop before compressed scan data. */
export function sizeOf(file: Uint8Array): Size | undefined {
  const view = new DataView(file.buffer, file.byteOffset, file.byteLength);
  if (file.length < 2 || view.getUint16(0) !== 0xffd8) return undefined;
  let at = 2;
  while (at + 4 <= file.length && file[at] === 0xff) {
    const marker = view.getUint8(at + 1);
    if (marker === 0xff) {
      at++;
      continue;
    }
    if (marker === 0xda || marker === 0xd9 || marker === 0xd8 || marker === 0) return undefined;
    const length = view.getUint16(at + 2);
    if (length < 2 || at + 2 + length > file.length) return undefined;
    if (FRAMES.has(marker)) {
      // Eight bytes followed by three bytes per colour component, at least one for grey.
      if (length < 11 || length !== 8 + 3 * view.getUint8(at + 9)) return undefined;
      const height = view.getUint16(at + 5);
      const width = view.getUint16(at + 7);
      return width > 0 && height > 0 ? { width, height } : undefined;
    }
    at += 2 + length;
  }
  return undefined;
}
