import { useSyncExternalStore } from 'react';
import { parseStatus } from '@ziyixi/proto/rpc-status';
import { BUILD_HEADER, UNKNOWN_ROUTE } from '../../shared/build';

/** The code tree this bundle was built from (vite.config.ts), which the Worker answers; empty in development. */
const BUILD = typeof import.meta.env.VITE_BUILD_SHA === 'string' ? import.meta.env.VITE_BUILD_SHA : '';
/** This build; a newer one, whose routes this bundle may still find; or one without a route this bundle calls. */
const SERVED = ['current', 'newer', 'gone'] as const;
export type Served = (typeof SERVED)[number];
let served: Served = 'current';
const listeners = new Set<() => void>();
/** How long after it was opened from the device a page says nothing of a newer build: the next open has that anyway. */
export const QUIET_MS = 60 * 60_000;
let telling: ReturnType<typeof setTimeout> | undefined;

// feature: app.outdated
/**
 * A tab opened before a release keeps running its old bundle, which may call routes the new Worker no longer
 * has. An answer from another build marks this tab outdated: the app asks for a reload above the page, which stays
 * with whatever is typed in it. Once an answer does not know the route (when either build is unnamed, as in
 * development, that alone marks the tab), the page cannot work and the reload prompt takes its place. The first open
 * after a release still has the build before it, from the device (offline-shell/quick): no tab is asked to reload then,
 * only one that stays open.
 */
export async function checkBuild(response: Response): Promise<void> {
  const build = response.headers.get(BUILD_HEADER);
  // The same build answering an unknown route is a bug in this bundle, which a reload would not fix.
  if (build && build === BUILD) return;
  const next: Served = (await unknownRoute(response)) ? 'gone' : build && BUILD ? 'newer' : 'current';
  const early = next === 'newer' && openedFromDevice() ? QUIET_MS - performance.now() : 0;
  if (early > 0) telling ??= setTimeout(() => mark('newer'), early);
  else mark(next);
}

function openedFromDevice(): boolean {
  const { serviceWorker } = navigator as { serviceWorker?: ServiceWorkerContainer };
  return (serviceWorker?.controller ?? null) !== null;
}

function mark(next: Served): void {
  if (SERVED.indexOf(next) <= SERVED.indexOf(served)) return;
  served = next;
  for (const listener of listeners) listener();
}

/** The Worker's answer for a path no route has, or for a method its path does not take. */
async function unknownRoute(response: Response): Promise<boolean> {
  if (response.status === 405) return true;
  if (response.status !== 404) return false;
  const body: unknown = await response
    .clone()
    .json()
    .catch(() => undefined);
  return parseStatus(404, body)?.message === UNKNOWN_ROUTE;
}

/** Whether the build that serves Tasks no longer has a route this bundle calls. */
export function isGone(): boolean {
  return served === 'gone';
}

/** What the answers so far showed about the build that serves Tasks. */
export function useServed(): Served {
  return useSyncExternalStore(subscribe, () => served);
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
