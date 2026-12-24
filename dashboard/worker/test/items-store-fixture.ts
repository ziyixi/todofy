/**
 * An inbox on HomeState's real schema in node:sqlite (backup-fixture.ts) for the items tests: synthetic conditions, and
 * the projection as a tick runs it.
 */
import type { AuditRef, ReadRows } from '../src/items/audit.ts';
import { projectItems, type InboxCondition, type Projection, type ProjectionOptions } from '../src/items/project.ts';
import type { InboxPolicy, Item } from '../src/items/schema.ts';
import { ItemStore } from '../src/items/store.ts';
import type { SignalCard } from '../src/signal-cards.ts';
import { homeStore, type SqliteStore } from './backup-fixture.ts';
import { bounds, card } from './items-fixture.ts';

export const MINUTE = 60_000;
export const HOUR = 60 * MINUTE;
/** HomeState's cron. */
export const TICK = 30 * MINUTE;

/** The repair run and the owner, as the audit names them. */
export const AGENT: AuditRef = { via: 'ops', lease_id: 'lease-1' };
export const OWNER: AuditRef = { via: 'ops_owner', request_id: '00000000-0000-4000-8000-000000000001' };

export interface Inbox {
  readonly store: SqliteStore;
  readonly items: ItemStore;
  readonly readRows: ReadRows;
}

/** An inbox on `store` (a new HomeState store by default) under `policy` (synthetic bounds by default). */
export function inbox(policy: InboxPolicy | null = bounds(), store = homeStore()): Inbox {
  const readRows: ReadRows = <T extends Record<string, SqlStorageValue>>(
    query: string,
    ...values: SqlStorageValue[]
  ): T[] => store.storage.sql.exec<T>(query, ...values).toArray();
  return { store, items: new ItemStore(store.storage, readRows, () => policy), readRows };
}

/** A condition of Mail Hero's, as the digest finalizes it. */
export function condition(code: string, overrides: Partial<InboxCondition> = {}): InboxCondition {
  return { source: 'mail-hero', code, severity: 'warning', since: null, metrics: {}, ...overrides };
}

interface Seeing extends ProjectionOptions {
  /** What is absent has recovered (the default), or its source could not be read. */
  readonly gone?: boolean;
}

/**
 * A tick at `at` that sees `present` (conditions, or Mail Hero's codes). An error `cards` has none for opens its item at
 * once and is the repair run's.
 */
export function see(
  items: ItemStore,
  at: number,
  present: readonly (InboxCondition | string)[],
  { gone = true, cards = [], ...options }: Seeing = {},
): Projection {
  const conditions = present.map((entry) => (typeof entry === 'string' ? condition(entry) : entry));
  const atOnce = conditions.map(({ source, code }) => card({ source, code, wait_minutes: 0 }));
  const all: readonly SignalCard[] = [...atOnce, ...cards];
  return projectItems(items, conditions, at, () => gone, { ...options, cards: all });
}

/** A projection's counts: `some` and zero for the rest. */
export const counts = (some: Partial<Projection>): Projection => ({
  created: 0,
  reopened: 0,
  unavailable: 0,
  recovered: 0,
  held: 0,
  ...some,
});

/** The item of `app`'s `code`, which there is. */
export function itemOf(items: ItemStore, code: string, app = 'mail-hero'): Item {
  const item = items.find(app, code);
  if (item === null) throw new Error(`no synthetic item ${app}/${code}`);
  return item;
}

/** The new item of Mail Hero's `code`, opened at `at`. */
export function opened(items: ItemStore, code: string, at: number): Item {
  see(items, at, [code], { gone: false });
  return itemOf(items, code);
}
