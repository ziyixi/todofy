/** What the console leaves on the device: an issue also tells of the owner's mail and tasks. */
import { expect, it, vi } from 'vitest';
import { read } from './api.ts';
import { EDITION, READY_RUN, serve, world } from './test/world.tsx';

it('keeps the lists and sums, never an issue', async () => {
  const kept: string[] = [];
  const cache = { put: (key: string) => Promise.resolve(void kept.push(key)) };
  vi.stubGlobal('caches', { open: () => Promise.resolve(cache), match: () => Promise.resolve(undefined) });
  const requested = serve(world());
  await Promise.all([read.edition(EDITION), read.rendering(EDITION), read.run(READY_RUN), read.modelCalls(READY_RUN)]);
  await Promise.all([read.overview(), read.runs(), read.sourceCatalog()]);
  expect(requested).toHaveLength(7);
  await vi.waitFor(() =>
    expect(kept.toSorted()).toEqual(['/api/v1/overview', '/api/v1/runs', '/api/v1/sourceCatalog']),
  );
});
