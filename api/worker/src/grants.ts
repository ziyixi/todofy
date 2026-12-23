/** What a program may do: how the owner's grant is checked and kept, and whether it opens a method. */
import type { Grant } from '@ziyixi/proto/api/ui/v1/program_pb';
import { Effect } from '@ziyixi/proto/common/effect/v1/effect_pb';
import { appNamed, methodNamed, nameOf, type Found } from './catalog.ts';
import { apiError, type Reason } from './reasons.ts';

export interface StoredGrant {
  readonly read_apps: readonly string[];
  readonly change_apps: readonly string[];
  readonly methods: readonly string[];
}

/**
 * Why a grant does not open a method; null when it does. An app is opened for what reads, or for what reads and changes;
 * what deletes, spends, sends or operates is opened one method at a time, and what only the page does never.
 */
export function refusalOf(grant: StoredGrant, found: Found): Reason | null {
  const { app } = found.app;
  const { effect } = found.method;
  if (effect === Effect.PAGE_ONLY) return 'PAGE_ONLY';
  const reads = effect === Effect.READ;
  const opened =
    (reads && grant.read_apps.includes(app)) ||
    ((reads || effect === Effect.CHANGE) && grant.change_apps.includes(app)) ||
    grant.methods.includes(nameOf(found));
  return opened ? null : 'NOT_GRANTED';
}

const listed = (names: readonly string[], known: (name: string) => boolean): string[] => {
  if (!names.every(known)) throw apiError('NOT_GRANTABLE');
  return [...new Set(names)].sort();
};

/** The grant as it is kept, when everything it names can be given. */
export function checkedGrant(grant: Grant | undefined): StoredGrant {
  const isApp = (name: string): boolean => appNamed(name) !== undefined;
  const isMethod = (name: string): boolean => {
    const effect = methodNamed(name)?.method.effect;
    return effect !== undefined && effect !== Effect.PAGE_ONLY;
  };
  return {
    read_apps: listed(grant?.readApps ?? [], isApp),
    change_apps: listed(grant?.changeApps ?? [], isApp),
    methods: listed(grant?.methods ?? [], isMethod),
  };
}
