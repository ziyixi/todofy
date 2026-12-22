/**
 * What one pass over the page has already read: texts and fingerprints are asked for many times over, and each costs a
 * walk over the element. A pass never yields, so the page cannot change under it.
 */
import type { Fingerprint } from '../src/page-types.ts';
import type { BlockElement } from './blocks.ts';

interface Memo {
  readonly texts: Map<Element, string>;
  readonly prints: Map<Element, Fingerprint>;
  blocks: BlockElement[] | null;
  headings: readonly Element[] | null;
}

let current: Memo | null = null;

export function memo(): Memo | null {
  return current;
}

/** Runs `work` in one pass (its own, or the one it is already in). */
export function pass<T>(work: () => T): T {
  if (current !== null) return work();
  current = { texts: new Map(), prints: new Map(), blocks: null, headings: null };
  try {
    return work();
  } finally {
    current = null;
  }
}
