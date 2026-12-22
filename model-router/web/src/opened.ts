/**
 * What the 模型 page has open, kept in the address (`#/overview/app/todofy`): a reload keeps it, going back leaves it.
 * There is one detail window; opening another thing changes what it shows.
 */
import { useSyncExternalStore } from 'react';
import { closeWindow } from './window-history';

const KINDS = ['app', 'model', 'day', 'speed', 'calls', 'budget', 'models'] as const;
export type Kind = (typeof KINDS)[number];

export interface Opened {
  kind: Kind;
  /** The caller, the native model or the UTC day (2026-12-21); empty for the kinds that are about all of them. */
  id: string;
}

const HOME = '#/overview';

export function readOpened(hash: string): Opened | null {
  const [root, page, name, ...rest] = hash.split('/');
  const kind = KINDS.find((each) => each === name);
  if (root !== '#' || page !== 'overview' || kind === undefined) return null;
  try {
    const id = decodeURIComponent(rest.join('/'));
    return kind === 'day' && Number.isNaN(Date.parse(`${id}T00:00:00Z`)) ? null : { kind, id };
  } catch {
    return null;
  }
}

export function openThing(kind: Kind, id = ''): void {
  window.location.hash = `${HOME}/${kind}${id ? `/${encodeURIComponent(id)}` : ''}`;
}

export function closeOpened(): void {
  closeWindow(HOME);
}

function subscribe(changed: () => void): () => void {
  window.addEventListener('hashchange', changed);
  return () => window.removeEventListener('hashchange', changed);
}

export function useOpened(): Opened | null {
  return readOpened(useSyncExternalStore(subscribe, () => window.location.hash));
}
