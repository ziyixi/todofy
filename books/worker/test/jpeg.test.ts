/** How large a picture says it is. */
import { describe, expect, it } from 'vitest';
import { sizeOf } from '../src/jpeg.ts';

const START = [0xff, 0xd8];
/** A segment a camera or a scanner writes before the picture's own head, with what looks like one inside it. */
const NOTE = [0xff, 0xe0, 0, 8, 0xff, 0xc0, 0, 11, 8, 9];
const TABLE = [0xff, 0xc4, 0, 4, 1, 2];
const two = (value: number) => [value >> 8, value & 0xff];
const head = (marker: number, height: number, width: number) =>
  [[0xff, marker, 0, 11, 8], two(height), two(width), [1, 1, 0x11, 0]].flat();
const size = (...bytes: number[]) => sizeOf(new Uint8Array(bytes));

describe('the size of a JPEG', () => {
  it('is what the head of its frame says, whatever stands before it', () => {
    expect(size(...START, ...head(0xc0, 2576, 1857))).toEqual({ width: 1857, height: 2576 });
    expect(size(...START, ...NOTE, ...TABLE, ...head(0xc2, 40, 300))).toEqual({ width: 300, height: 40 });
  });

  it('is read in a part of a larger buffer as well', () => {
    const whole = new Uint8Array([1, 2, 3, ...START, ...head(0xc0, 40, 300)]);
    expect(sizeOf(whole.subarray(3))).toEqual({ width: 300, height: 40 });
  });

  it.each([
    ['nothing', []],
    ['another file', [0x89, 0x50, 0x4e, 0x47, ...head(0xc0, 40, 300)]],
    ['a JPEG cut before its head', [...START, ...NOTE]],
    ['a JPEG cut in its head', [...START, ...head(0xc0, 40, 300).slice(0, 8)]],
    ['a head without a width', [...START, ...head(0xc0, 40, 0)]],
    ['bytes that are no segments', [...START, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10]],
  ])('is not known of %s', (_name, bytes) => {
    expect(size(...bytes)).toBeUndefined();
  });
});
