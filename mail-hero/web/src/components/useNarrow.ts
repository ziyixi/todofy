import { useSyncExternalStore } from 'react';

/** The width under which a page with a reader beside its list shows the list alone (styles.css has the same number). */
const NARROW = '(max-width: 900px)';

function subscribe(changed: () => void): () => void {
  const query = window.matchMedia(NARROW);
  query.addEventListener('change', changed);
  return () => query.removeEventListener('change', changed);
}

export function useNarrow(): boolean {
  return useSyncExternalStore(subscribe, () => window.matchMedia(NARROW).matches);
}
