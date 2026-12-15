/**
 * What an app reports of its second copy (src/status.ts): the closed status, ops-v1's counters and warnings, the same as
 * signals of the app's own severity, and whether the copy is stale; and the newest backup an app's state names.
 */
import { expect, it } from 'vitest';
import {
  COPY_FAILURES,
  COPY_KEY,
  COPY_STATUSES,
  copyFacts,
  copyOps,
  copySignals,
  copyStale,
  newestOf,
  runCopy,
  type CopyDeps,
  type CopyFacts,
  type CopyState,
} from '../src/index.ts';
import { FakeBackupObjects, MemoryKv } from '../src/testing.ts';
import { MemoryBucket, putBackup, source, synthetic } from './helpers.ts';

const T0 = Date.parse('2026-11-28T10:00:00Z');
const DAY = 86_400_000;
/** A synthetic stale bound for these tests (each app passes its own backup_stale bound). */
const STALE = 2 * DAY;
const FIRST = 'backups/2026-11-28T100000Z/';

function setup() {
  const bucket = new MemoryBucket();
  const kv = new MemoryKv();
  const copies = new FakeBackupObjects();
  const deps = (prefix: string | null): CopyDeps => ({
    kv,
    copies,
    source: source(bucket),
    newest: prefix === null ? null : { prefix, backup_at: T0 },
  });
  return { bucket, kv, copies, deps };
}

it('without the binding the copy is not_configured and ops-v1 hears nothing', () => {
  const { bucket, kv } = setup();
  const facts = copyFacts({ kv, copies: undefined, source: source(bucket), newest: { prefix: FIRST, backup_at: T0 } });
  expect(facts).toEqual({ status: 'not_configured', copied_at: null, backup_at: null, code: null, since: null });
  expect(copyOps(facts, T0 + 100 * DAY, STALE)).toEqual({ counters: {}, warnings: [] });
});

it('waits, copies, is ok; a newer backup waits again; counters name the copy and its backup', async () => {
  const { bucket, kv, deps } = setup();
  expect(copyFacts(deps(null)).status).toBe('waiting');
  putBackup(bucket, FIRST, [10]);
  await runCopy(deps(FIRST), T0);
  expect(copyFacts(deps(FIRST))).toMatchObject({ status: 'copying', copied_at: null, since: T0 });
  await runCopy(deps(FIRST), T0 + 1000);
  const facts = copyFacts(deps(FIRST));
  expect(facts).toEqual({ status: 'ok', copied_at: T0 + 1000, backup_at: T0, code: null, since: T0 });
  expect(copyOps(facts, T0 + DAY, STALE)).toEqual({
    counters: { second_copy_at_ms: T0 + 1000, second_copy_backup_at_ms: T0 },
    warnings: [],
  });
  expect(copyFacts(deps('backups/2026-11-29T100000Z/')).status).toBe('waiting');
  expect(COPY_STATUSES).toContain(facts.status);
  expect(kv.get<CopyState>(COPY_KEY)?.copied?.prefix).toBe(FIRST);
});

it('warns second_copy_failed with its code until a copy completes, and second_copy_stale past the bound', async () => {
  const { bucket, copies, deps } = setup();
  putBackup(bucket, FIRST, [10]);
  await copies.preload(`${FIRST}t/00001.ndjson.gz`, synthetic(10, 5));
  await runCopy(deps(FIRST), T0);
  await runCopy(deps(FIRST), T0 + 1000);
  const failed = copyFacts(deps(FIRST));
  expect(failed).toMatchObject({ status: 'failed', code: 'copy_conflict', copied_at: null });
  expect(COPY_FAILURES).toContain(failed.code);
  expect(copyOps(failed, T0 + DAY, STALE).warnings).toEqual([
    { code: 'second_copy_failed', metrics: { copy_conflict: 1 } },
  ]);
  // No copy for longer than the bound since the copy found its binding.
  expect(copyOps(failed, T0 + STALE + 1, STALE).warnings).toEqual([
    { code: 'second_copy_failed', metrics: { copy_conflict: 1 } },
    { code: 'second_copy_stale', metrics: { has_copy: 0 } },
  ]);
  // A copy whose backup is older than the bound.
  const old = { status: 'ok' as const, copied_at: T0 + 1000, backup_at: T0, code: null, since: T0 };
  expect(copyOps(old, T0 + STALE, STALE).warnings).toEqual([]);
  expect(copyOps(old, T0 + STALE + 5000, STALE).warnings).toEqual([
    { code: 'second_copy_stale', metrics: { age_seconds: STALE / 1000 + 5, has_copy: 1 } },
  ]);
});

it('warns second_copy_missing with the files the last check found gone, until a check finds none', () => {
  const { bucket, kv, deps } = setup();
  const state: CopyState = {
    since: T0,
    copied: { prefix: FIRST, backup_at: T0, copied_at: T0 + 1000, objects: 2 },
    failed: null,
    job: null,
    missing: { prefix: FIRST, files: 2 },
  };
  kv.put(COPY_KEY, state);
  putBackup(bucket, FIRST, [10]);
  const facts = copyFacts(deps(FIRST));
  expect(facts).toMatchObject({ status: 'ok', missing: 2 });
  expect(copyOps(facts, T0 + DAY, STALE).warnings).toEqual([
    { code: 'second_copy_missing', metrics: { copy_missing: 2 } },
  ]);
  kv.put(COPY_KEY, { ...state, missing: null });
  expect(copyFacts(deps(FIRST))).not.toHaveProperty('missing');
  expect(copyOps(copyFacts(deps(FIRST)), T0 + DAY, STALE).warnings).toEqual([]);
});

it('reports nothing without facts; signals carry the warnings with the severity the app gives', () => {
  for (const none of [null, undefined]) {
    expect(copyOps(none, T0, STALE)).toEqual({ counters: {}, warnings: [] });
    expect(copySignals(none, T0, STALE, 'WARNING')).toEqual({ counters: {}, signals: [] });
  }
  const failed: CopyFacts = {
    status: 'failed',
    copied_at: T0 + 1000,
    backup_at: T0,
    code: 'copy_conflict',
    since: T0,
    missing: 1,
  };
  const now = T0 + STALE + 2000;
  const { counters, warnings } = copyOps(failed, now, STALE);
  expect(copySignals(failed, now, STALE, 3)).toEqual({
    counters,
    signals: warnings.map((warning) => ({ code: warning.code, severity: 3, metrics: warning.metrics })),
  });
  expect(copySignals(failed, now, STALE, 3).signals.map((signal) => signal.code)).toEqual([
    'second_copy_failed',
    'second_copy_missing',
    'second_copy_stale',
  ]);
  const notConfigured: CopyFacts = { status: 'not_configured', copied_at: null, backup_at: T0, code: null, since: T0 };
  expect(copySignals(notConfigured, now, STALE, 3)).toEqual({ counters: {}, signals: [] });
});

it('is stale exactly when copyOps warns second_copy_stale', () => {
  const ok: CopyFacts = { status: 'ok', copied_at: T0 + 1000, backup_at: T0, code: null, since: T0 };
  expect(copyStale(ok, T0 + STALE, STALE)).toBe(false);
  expect(copyStale(ok, T0 + STALE + 1, STALE)).toBe(true);
  const none: CopyFacts = { status: 'waiting', copied_at: null, backup_at: null, code: null, since: T0 };
  expect(copyStale(none, T0 + STALE + 1, STALE)).toBe(true);
  expect(copyStale({ ...none, since: null }, T0 + 100 * DAY, STALE)).toBe(false);
  const notConfigured: CopyFacts = {
    status: 'not_configured',
    copied_at: null,
    backup_at: null,
    code: null,
    since: T0,
  };
  expect(copyStale(notConfigured, T0 + 100 * DAY, STALE)).toBe(false);
});

it("names the newest complete backup an app's state holds, none before the first", () => {
  expect(newestOf({ last_key: FIRST, last_backup_at: T0 })).toEqual({ prefix: FIRST, backup_at: T0 });
  expect(newestOf({ last_key: '', last_backup_at: T0 })).toBeNull();
  expect(newestOf({ last_key: FIRST, last_backup_at: null })).toBeNull();
  expect(newestOf(null)).toBeNull();
  expect(newestOf(undefined)).toBeNull();
});
