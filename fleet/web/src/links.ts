/**
 * What is open over the overview, kept in the address (`#/job/<alias>`, a day of it `#/job/<alias>/2026-10-02`), so a reload or a shared link opens the same
 * window and the phone's back gesture closes it.
 */
import { useCallback, useEffect, useState } from 'react';

export const METRIC_KINDS = ['cpu', 'memory', 'network', 'disk'] as const;
export type MetricKind = (typeof METRIC_KINDS)[number];
const PAGES = ['host', 'services', 'tunnel', 'jobs', 'backups', 'releases'] as const;
type PageKind = (typeof PAGES)[number];

export type Opened =
  | { readonly kind: PageKind }
  | { readonly kind: 'app'; readonly key: string }
  /** A job's latest runs, or the runs of one local calendar day (2026-10-02). */
  | { readonly kind: 'job'; readonly key: string; readonly day?: string }
  | { readonly kind: 'metric'; readonly metric: MetricKind }
  | { readonly kind: 'moment'; readonly at: number };

/** Not a window: the map further down the overview. */
export const MAP_HASH = '#/map';

const ALIAS = /^(-|[a-z][a-z0-9_-]{0,31})$/;

/** A moment's local calendar day as an address writes it. */
export function dayKey(at: number): string {
  const day = new Date(at);
  const two = (value: number): string => String(value).padStart(2, '0');
  return `${String(day.getFullYear())}-${two(day.getMonth() + 1)}-${two(day.getDate())}`;
}
/** The midnight a day of an address begins at. */
export function dayStart(day: string): number {
  const [year = 0, month = 0, date = 0] = day.split('-').map(Number);
  return new Date(year, month - 1, date).getTime();
}
export function dayAfter(start: number): number {
  const day = new Date(start);
  return new Date(day.getFullYear(), day.getMonth(), day.getDate() + 1).getTime();
}
const isDay = (text: string): boolean => /^\d{4}-\d{2}-\d{2}$/.test(text) && dayKey(dayStart(text)) === text;

export function parseOpened(hash: string): Opened | null {
  const [first = '', second = '', third] = hash.replace(/^#\/?/, '').split('/');
  const page = PAGES.find((name) => name === first);
  if (page !== undefined) return { kind: page };
  if (first === 'app' && ALIAS.test(second)) return { kind: 'app', key: second };
  if (first === 'job' && ALIAS.test(second)) {
    if (third === undefined) return { kind: 'job', key: second };
    return isDay(third) ? { kind: 'job', key: second, day: third } : null;
  }
  const metric = METRIC_KINDS.find((name) => name === second);
  if (first === 'metric' && metric !== undefined) return { kind: 'metric', metric };
  if (first === 'at' && /^\d{9,11}$/.test(second)) return { kind: 'moment', at: Number(second) * 1000 };
  return null;
}

export function openedHash(opened: Opened): string {
  switch (opened.kind) {
    case 'job':
      return `#/job/${opened.key}${opened.day === undefined ? '' : `/${opened.day}`}`;
    case 'app':
      return `#/app/${opened.key}`;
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
