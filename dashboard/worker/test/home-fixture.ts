/** A HomeState on a node:sqlite store (backup-fixture.ts) with synthetic bindings. */
import mailHeroDegraded from '../../../contracts/ops-v1/fixtures/OpsStatus/mail-hero-degraded.json';
import guardNormal from '../../../contracts/ops-v1/fixtures/GuardState/normal.json';
import type { Env } from '../src/env.ts';
import { HomeState } from '../src/state.ts';
import type { MemoryBucket, SqliteStore } from './backup-fixture.ts';

/** The row the Settings workflow writes for `policy`. */
export const policyRow = (policy: string) => ({
  body: policy,
  revision: 'a'.repeat(40),
  updated_ms: 1_790_000_000_000,
});

/** Home's D1 as the Settings workflow left it: `policy` in the one row Home reads (src/settings.ts). */
export function policyDatabase(policy: string): D1Database {
  return {
    prepare: () => ({ bind: () => ({ first: () => Promise.resolve(policyRow(policy)) }) }),
  } as unknown as D1Database;
}

/** Its D1 holds `policy`, or there is none. */
export function home(
  store: SqliteStore,
  bucket?: MemoryBucket,
  policy?: string,
  bindings: Record<string, unknown> = {},
): HomeState {
  const storage = {
    ...store.storage,
    getAlarm: () => Promise.resolve(null),
    setAlarm: () => Promise.resolve(),
    deleteAlarm: () => Promise.resolve(),
  } as unknown as DurableObjectStorage;
  const ctx = {
    storage,
    id: { equals: () => true },
    blockConcurrencyWhile: <T>(fn: () => Promise<T>): Promise<T> => fn(),
  } as unknown as DurableObjectState;
  const env = {
    ACCOUNT_ID: '0'.repeat(32),
    CF_ANALYTICS_TOKEN: '',
    BUILD_SHA: 'unittest',
    CANARY_ENABLED: 'false',
    HOME: { idFromName: () => ({}) },
    MAIL_HERO: { status: () => Promise.resolve(mailHeroDegraded), setGuard: () => Promise.resolve(guardNormal) },
    ...(bucket === undefined ? {} : { HOME_BACKUPS: bucket.bucket }),
    ...(policy === undefined ? {} : { DB: policyDatabase(policy) }),
    ...bindings,
  } as unknown as Env;
  return new HomeState(ctx, env);
}
