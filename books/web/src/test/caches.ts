/** The browser's caches, which jsdom lacks, and how much they take before the disk is full. */
import { vi } from 'vitest';

export class Caches {
  readonly all = new Map<string, Map<string, { readonly body: ArrayBuffer; readonly type: string }>>();
  room = Infinity;

  get bytes(): number {
    return [...this.all.values()].reduce(
      (sum, cache) => sum + [...cache.values()].reduce((part, { body }) => part + body.byteLength, 0),
      0,
    );
  }

  private answer(name: string, path: string): Response | undefined {
    const kept = this.all.get(name)?.get(path);
    return kept === undefined ? undefined : new Response(kept.body, { headers: { 'content-type': kept.type } });
  }

  readonly storage = {
    open: (name: string) => {
      if (!this.all.has(name)) this.all.set(name, new Map());
      return Promise.resolve({
        match: (path: string) => Promise.resolve(this.answer(name, path)),
        put: async (path: string, response: Response) => {
          const body = await response.arrayBuffer();
          if (this.bytes + body.byteLength > this.room) throw new DOMException('no room', 'QuotaExceededError');
          this.all.get(name)?.set(path, { body, type: response.headers.get('content-type') ?? '' });
        },
      });
    },
    keys: () => Promise.resolve([...this.all.keys()]),
    delete: (name: string) => Promise.resolve(this.all.delete(name)),
    match: (path: string, { cacheName = '' } = {}) =>
      Promise.resolve(
        [...this.all.keys()]
          .filter((name) => cacheName === '' || name === cacheName)
          .map((name) => this.answer(name, path))
          .find((answer) => answer !== undefined),
      ),
  };
}

/** Gives the page caches of its own until the test ends. */
export function withCaches(): Caches {
  const caches = new Caches();
  vi.stubGlobal('caches', caches.storage);
  return caches;
}
