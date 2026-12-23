/** The scan's dimensions come from its JPEG frame, including when a metadata segment contains its own thumbnail. */
import { describe, expect, it } from 'vitest';
import { sizeOf } from '../src/jpeg.ts';

const START = [0xff, 0xd8];
const frame = (width: number, height: number, marker = 0xc0) => [
  0xff,
  marker,
  0,
  11,
  8,
  height >> 8,
  height & 255,
  width >> 8,
  width & 255,
  1,
  1,
  0x11,
  0,
];
const size = (...bytes: number[]) => sizeOf(new Uint8Array(bytes));

describe('the size of a JPEG', () => {
  it('reads baseline and progressive frames, skipping tables, metadata and marker padding', () => {
    const thumbnail = [0xff, 0xe0, 0, 15, ...frame(12, 15)];
    const table = [0xff, 0xc4, 0, 4, 1, 2];
    expect(size(...START, ...frame(1857, 2576))).toEqual({ width: 1857, height: 2576 });
    expect(size(...START, ...thumbnail, ...table, 0xff, ...frame(300, 40, 0xc2))).toEqual({ width: 300, height: 40 });
  });

  it('reads only the requested part of a buffer', () => {
    const whole = new Uint8Array([1, 2, 3, ...START, ...frame(300, 40)]);
    expect(sizeOf(whole.subarray(3))).toEqual({ width: 300, height: 40 });
    expect(sizeOf(whole.subarray(3, -1))).toBeUndefined();
  });

  it.each([
    ['an empty file', []],
    ['a different file', [0x89, 0x50, 0x4e, 0x47, ...frame(300, 40)]],
    ['an unfinished marker', [...START, 0xff]],
    ['a truncated segment', [...START, 0xff, 0xe0, 0, 100, ...frame(300, 40)]],
    ['a segment shorter than its length field', [...START, 0xff, 0xe0, 0, 0, ...frame(300, 40)]],
    ['a truncated frame', [...START, ...frame(300, 40).slice(0, 9)]],
    ['a frame without a component', [...START, 0xff, 0xc0, 0, 8, 8, 0, 40, 0, 30, 0]],
    ['a frame with no width', [...START, ...frame(0, 40)]],
    ['a frame with no height', [...START, ...frame(300, 0)]],
    ['a frame after the scan starts', [...START, 0xff, 0xda, 0, 2, ...frame(300, 40)]],
    ['a frame after the image ends', [...START, 0xff, 0xd9, 0, 2, ...frame(300, 40)]],
    ['bytes outside a segment', [...START, 1, 2, 3, ...frame(300, 40)]],
  ])('rejects %s', (_name, bytes) => {
    expect(size(...bytes)).toBeUndefined();
  });
});
