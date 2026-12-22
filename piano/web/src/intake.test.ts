import { expect, it, vi } from 'vitest';
import { FILES_MAX_BYTES, PICTURES_MAX } from '../../worker/src/limits.ts';
import { contentsOf, type Parcel } from './intake.ts';

const MIB = 1024 * 1024;

/** Pictures of these sizes, chosen together; whether they were read. */
function picturesOf(sizes: readonly number[]): { parcel: Parcel; read: () => Promise<ArrayBuffer> } {
  const read = vi.fn(() => Promise.resolve(new ArrayBuffer(1)));
  const files = sizes.map((size) =>
    Object.defineProperties(new File([], 'page.jpg'), { size: { value: size }, arrayBuffer: { value: read } }),
  );
  return { parcel: { title: 'A Long Book', kind: 'pictures', files }, read };
}

it('reads as many pictures as the server takes', async () => {
  const { parcel } = picturesOf([FILES_MAX_BYTES - PICTURES_MAX + 1, ...Array<number>(PICTURES_MAX - 1).fill(1)]);
  await expect(contentsOf(parcel)).resolves.toHaveLength(PICTURES_MAX);
});

it('refuses more pictures than the server takes, and says how many', async () => {
  const { parcel, read } = picturesOf(Array<number>(PICTURES_MAX + 1).fill(1));
  await expect(contentsOf(parcel)).rejects.toThrow('一份谱最多 400 张图片，这里有 401 张。分成几份再放进来。');
  expect(read).not.toHaveBeenCalled();
});

it('refuses files that are too large together before it reads them', async () => {
  const { parcel, read } = picturesOf([200 * MIB, 56 * MIB + 1]);
  await expect(contentsOf(parcel)).rejects.toThrow('一份谱最多 256 MB，这份有 257 MB。分成几份再放进来。');
  expect(read).not.toHaveBeenCalled();
});
