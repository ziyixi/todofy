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

// feature: app.outdated
/**
 * A tab opened before a release keeps running its old bundle, which may call routes the new Worker no longer
 * has. An answer from another build marks this tab outdated: the app asks for a reload above the page, which stays
 * with whatever is typed in it. Once an answer does not know the route (when either build is unnamed, as in
 * development, that alone marks the tab), the page cannot work and the reload prompt takes its place.
 */
export async function checkBuild(response: Response): Promise<void> {
  const build = response.headers.get(BUILD_HEADER);
  // The same build answering an unknown route is a bug in this bundle, which a reload would not fix.
  if (build && build === BUILD) return;
  const next: Served = (await unknownRoute(response)) ? 'gone' : build && BUILD ? 'newer' : 'current';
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

export function isOutdated(): boolean {
  return served !== 'current';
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
