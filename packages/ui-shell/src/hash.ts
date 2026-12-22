import { useSyncExternalStore } from 'react';

function follow(changed: () => void): () => void {
  window.addEventListener('hashchange', changed);
  return () => window.removeEventListener('hashchange', changed);
}

/** The address's hash as it is now, for a page whose address names its open window. */
export const useHash = (): string => useSyncExternalStore(follow, () => window.location.hash);

export function go(hash: string): void {
  window.location.hash = hash;
}
