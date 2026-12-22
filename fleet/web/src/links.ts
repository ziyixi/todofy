/**
 * What is open over the overview, kept in the address (`#/job/<alias>`), so a reload or a shared link opens the same
 * window and the phone's back gesture closes it.
 */
import { useCallback, useEffect, useState } from 'react';

export const METRIC_KINDS = ['cpu', 'memory', 'network', 'disk'] as const;
export type MetricKind = (typeof METRIC_KINDS)[number];
const PAGES = ['host', 'services', 'tunnel', 'jobs', 'backups', 'releases'] as const;
type PageKind = (typeof PAGES)[number];

export type Opened =
  | { readonly kind: PageKind }
  | { readonly kind: 'job' | 'app'; readonly key: string }
  | { readonly kind: 'metric'; readonly metric: MetricKind }
  | { readonly kind: 'moment'; readonly at: number };

/** Not a window: the map further down the overview. */
export const MAP_HASH = '#/map';

const ALIAS = /^(-|[a-z][a-z0-9_-]{0,31})$/;

export function parseOpened(hash: string): Opened | null {
  const [first = '', second = ''] = hash.replace(/^#\/?/, '').split('/');
  const page = PAGES.find((name) => name === first);
  if (page !== undefined) return { kind: page };
  if ((first === 'job' || first === 'app') && ALIAS.test(second)) return { kind: first, key: second };
  const metric = METRIC_KINDS.find((name) => name === second);
  if (first === 'metric' && metric !== undefined) return { kind: 'metric', metric };
  if (first === 'at' && /^\d{9,11}$/.test(second)) return { kind: 'moment', at: Number(second) * 1000 };
  return null;
}

export function openedHash(opened: Opened): string {
  switch (opened.kind) {
    case 'job':
    case 'app':
      return `#/${opened.kind}/${opened.key}`;
    case 'metric':
      return `#/metric/${opened.metric}`;
    case 'moment':
      return `#/at/${String(Math.round(opened.at / 1000))}`;
    default:
      return `#/${opened.kind}`;
  }
}

export interface OpenedState {
  readonly opened: Opened | null;
  readonly open: (next: Opened) => void;
  readonly close: () => void;
}

export function useOpened(): OpenedState {
  const [opened, setOpened] = useState(() => parseOpened(window.location.hash));
  useEffect(() => {
    const update = (): void => setOpened(parseOpened(window.location.hash));
    window.addEventListener('hashchange', update);
    return () => window.removeEventListener('hashchange', update);
  }, []);
  const open = useCallback((next: Opened) => {
    window.location.hash = openedHash(next);
  }, []);
  const close = useCallback(() => {
    // The entry goes with the window: going back does not open it again.
    window.history.replaceState(null, '', '#/');
    setOpened(null);
  }, []);
  return { opened, open, close };
}
