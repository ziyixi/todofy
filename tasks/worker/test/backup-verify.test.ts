/**
 * Tasks' backup_verify (src/backup-verify.ts) in Node: a backup in an R2 bucket in memory, the jobs object's storage as
 * a Map and its ledger on node:sqlite (src/op-runs.ts). The manifest's own checks, every part's size, SHA-256 and
 * rows, the bounded steps and their retries, the refusals, the run through the ledger beside backup_now, and what Ops
 * reports.
 * The workerd suite (test/runtime/ops-catalog.test.ts) runs it through the real entrypoint on a real backup. Synthetic
 * rows only.
 */
import { createHash } from 'node:crypto';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { gzipSync } from 'node:zlib';
import { Severity } from '@ziyixi/proto/ops/v1/ops_pb';
import { describe, expect, it } from 'vitest';
import {
  BACKUP_FORMAT,
  backupNowHost,
  MANIFEST,
  STATE_KEY,
  type BackupState,
  type BackupStore,
  type SyncBackupStore,
} from '../src/backup-runner.ts';
import {
  checkPart,
  CONTINUE_MS,
  manifestParts,
  MAX_PARTS,
  PARTS_PER_STEP,
  runVerify,
  verifyHost,
  verifying,
  verifyOps,
  VERIFY_ERRORS,
  VERIFY_KEY,
  VERIFY_RETRY_MS,
  type VerifyState,
} from '../src/backup-verify.ts';
import type { Env } from '../src/env.ts';
import { OpRunStore } from '../src/op-runs.ts';

const NOW = Date.parse('2026-11-28T12:00:00Z');
const HOUR = 3_600_000;
const PREFIX = 'backups/2026-11-28T100000Z/';

/** An R2 bucket in memory: get and put, a chosen number of failing gets, every key read and every body read whole. */
class Bucket {
  readonly objects = new Map<string, Uint8Array>();
  readonly reads: string[] = [];
  readonly buffered: string[] = [];
  failures = 0;
  get(key: string) {
    this.reads.push(key);
    if (this.failures > 0) {
      this.failures -= 1;
      return Promise.reject(new Error('Synthetic R2 failure'));
    }
    const data = this.objects.get(key);
    if (data === undefined) return Promise.resolve(null);
    const copy = data.slice();
    return Promise.resolve({
      size: copy.byteLength,
      body: new Blob([copy]).stream(),
      arrayBuffer: () => {
        this.buffered.push(key);
        return Promise.resolve(copy.buffer);
      },
      text: () => Promise.resolve(new TextDecoder().decode(copy)),
    });
  }
  put(key: string, value: string | Uint8Array): void {
    this.objects.set(key, typeof value === 'string' ? new TextEncoder().encode(value) : value);
  }
}
/** The item at `index`, which the test expects to be there. */
function at<T>(list: readonly T[], index: number): T {
  const item = list[index];
  if (item === undefined) throw new Error(`No item ${String(index)}`);
  return item;
}
/** The jobs object's synchronous key-value storage over a Map, copying values as storage does. */
class Kv implements SyncBackupStore {
  readonly values = new Map<string, unknown>();
  get(key: string): unknown {
    return structuredClone(this.values.get(key));
  }
  put(key: string, value: unknown): void {
    this.values.set(key, structuredClone(value));
  }
  get verify(): VerifyState | undefined {
    return this.values.get(VERIFY_KEY) as VerifyState | undefined;
  }
}
/** BackupStore's promises over the same Map. */
function asyncStore(kv: Kv): BackupStore {
  return {
    get: <T>(key: string) => Promise.resolve(kv.get(key) as T | undefined),
    put: (key: string, value: unknown) => {
      kv.put(key, value);
      return Promise.resolve();
    },
  };
}
function sqlite() {
  const database = new DatabaseSync(':memory:');
  const sql = {
    exec(query: string, ...bindings: SQLInputValue[]) {
      const statement = database.prepare(query);
      const rows = statement.columns().length === 0 ? (statement.run(...bindings), []) : statement.all(...bindings);
      return { toArray: () => rows, one: () => rows[0] };
    },
  } as unknown as SqlStorage;
  return { sql, transactionSync: <T>(closure: () => T) => closure() };
}

/** A gzip part of `rows` lines, as backup-runner.ts stores one. */
function part(bucket: Bucket, key: string, rows: number) {
  const lines = Array.from({ length: rows }, (_, row) => JSON.stringify([row, `行 ${String(row)}`]));
  const data = new Uint8Array(gzipSync(`${lines.join('\n')}\n`));
  bucket.put(key, data);
  return { key, rows, bytes: data.byteLength, sha256: createHash('sha256').update(data).digest('hex') };
}
/** A complete backup under PREFIX: `tables` of `parts` parts each, its manifest written last. */
function backup(bucket: Bucket, tables = 2, parts = 3) {
  const manifest = {
    format: BACKUP_FORMAT,
    started_at: '2026-11-28T10:00:00Z',
    created_at: '2026-11-28T10:01:00Z',
    tasks: {
      schema_version: '0009_synthetic.sql',
      change_sequence: { start: 7, end: 7 },
      tables: Array.from({ length: tables }, (_, table) => {
        const list = Array.from({ length: parts }, (_, index) =>
          part(bucket, `${PREFIX}t${String(table)}/${String(index + 1).padStart(5, '0')}.ndjson.gz`, 3 + index),
        );
        return {
          name: `t${String(table)}`,
          columns: ['id', 'title'],
          key: ['id'],
          max_rowid: 99,
          rows: list.reduce((sum, item) => sum + item.rows, 0),
          bytes: list.reduce((sum, item) => sum + item.bytes, 0),
          parts: list,
        };
      }),
    },
  };
  bucket.put(PREFIX + MANIFEST, JSON.stringify(manifest));
  return manifest;
}
/** The backup state after that backup completed. */
function done(change: Partial<BackupState> = {}): BackupState {
  return {
    since: NOW - 30 * 24 * HOUR,
    next_run: NOW + 22 * HOUR,
    failed_jobs: 0,
    status: 'ok',
    last_backup_at: NOW - 2 * HOUR,
    last_key: PREFIX,
    error_code: '',
    job: null,
    ...change,
  };
}
const input = (runId: string, extra: Record<string, unknown> = {}) => ({
  run_id: runId,
  op: 'backup_verify',
  target: null,
  until: null,
  reason: 'owner_question',
  via: 'agent',
  ...extra,
});
/** The jobs object's ledger with both operations' real hosts, as jobs.ts builds it. */
function object(bucket: Bucket | null = new Bucket()) {
  const kv = new Kv();
  const env = { BACKUPS: bucket ?? undefined } as unknown as Env;
  const store = new OpRunStore(sqlite(), {
    backup_now: backupNowHost(env, kv, () => verifying(kv)),
    backup_verify: verifyHost(env, kv, STATE_KEY),
  });
  return { kv, env, store, steps: asyncStore(kv) };
}
/** Steps the verification at `now` until it ends: the number of steps. */
async function finish(env: Env, kv: Kv, now: number): Promise<number> {
  for (let steps = 1; steps < 1000; steps++) {
    await runVerify(env, asyncStore(kv), now);
    if (!kv.verify?.job) return steps;
  }
  throw new Error('The verification did not end');
}

describe('the manifest', () => {
  it('lists every part in order, and names what is wrong with a manifest it cannot check', () => {
    const bucket = new Bucket();
    const manifest = backup(bucket);
    const parts = manifestParts(JSON.stringify(manifest), PREFIX);
    expect(Array.isArray(parts) && parts.map((item) => item.key)).toEqual(
      manifest.tasks.tables.flatMap((table) => table.parts.map((item) => item.key)),
    );
    const broken = (change: (copy: typeof manifest) => void) => {
      const copy = structuredClone(manifest);
      change(copy);
      return manifestParts(JSON.stringify(copy), PREFIX);
    };
    expect(manifestParts('{', PREFIX)).toBe('manifest_invalid');
    expect(manifestParts('null', PREFIX)).toBe('manifest_invalid');
    expect(broken((copy) => (copy.format = 'tasks-d1-backup-v0'))).toBe('manifest_invalid');
    const elsewhere = 'backups/2026-01-01T000000Z/t0/00001.ndjson.gz';
    expect(broken((copy) => (at(at(copy.tasks.tables, 0).parts, 0).key = elsewhere))).toBe('manifest_invalid');
    expect(broken((copy) => (at(copy.tasks.tables, 1).rows += 1))).toBe('manifest_invalid');
    expect(broken((copy) => (at(copy.tasks.tables, 1).bytes -= 1))).toBe('manifest_invalid');
    expect(broken((copy) => (at(at(copy.tasks.tables, 0).parts, 1).sha256 = 'ABC'))).toBe('manifest_invalid');
    expect(broken((copy) => (at(at(copy.tasks.tables, 0).parts, 1).rows = -1))).toBe('manifest_invalid');
    // More parts than a verification reads.
    const many = Array.from({ length: MAX_PARTS + 1 }, (_, index) => ({
      key: `${PREFIX}t/${String(index)}`,
      rows: 1,
      bytes: 1,
      sha256: '0'.repeat(64),
    }));
    const tables = [{ rows: many.length, bytes: many.length, parts: many }];
    expect(manifestParts(JSON.stringify({ format: BACKUP_FORMAT, tasks: { tables } }), PREFIX)).toBe('too_many_parts');
  });
});

describe('a verification', () => {
  it('checks every part in bounded steps, then passes with its counts and reports them', async () => {
    const bucket = new Bucket();
    const manifest = backup(bucket, 3, 9);
    const { kv, env, store } = object(bucket);
    kv.put(STATE_KEY, done());
    const stored = new Map([...bucket.objects].map(([key, data]) => [key, data.slice()]));
    expect(store.run(input('op-2026-11-28-v001'), NOW)).toMatchObject({ state: 'queued', op: 'backup_verify' });
    // The first step reads the manifest and PARTS_PER_STEP parts, the next ones the rest.
    expect(await runVerify(env, asyncStore(kv), NOW)).toBe(NOW + CONTINUE_MS);
    expect(bucket.reads).toHaveLength(1 + PARTS_PER_STEP);
    expect(store.read('op-2026-11-28-v001', NOW)).toMatchObject({ state: 'running' });
    expect(await finish(env, kv, NOW + CONTINUE_MS)).toBe(1);
    const total = manifest.tasks.tables.flatMap((table) => table.parts);
    expect(bucket.reads.filter((key) => key === PREFIX + MANIFEST)).toHaveLength(2);
    expect(store.read('op-2026-11-28-v001', NOW + HOUR)).toMatchObject({
      state: 'succeeded',
      code: null,
      finished_at: new Date(NOW + CONTINUE_MS).toISOString(),
      counters: {
        parts: total.length,
        rows: total.reduce((sum, item) => sum + item.rows, 0),
        bytes: total.reduce((sum, item) => sum + item.bytes, 0),
        failed_parts: 0,
      },
    });
    expect(verifyOps(kv.verify?.last ?? null)).toEqual({
      counters: {
        backup_verify_at_ms: NOW + CONTINUE_MS,
        backup_verify_ok: 1,
        backup_verify_backup_at_ms: NOW - 2 * HOUR,
      },
      signals: [],
    });
    // It created, changed and deleted nothing.
    expect(bucket.objects).toEqual(stored);
    // A day's second run is refused; the next day's runs.
    expect(store.run(input('op-2026-11-28-v002'), NOW + 2 * HOUR)).toMatchObject({
      state: 'refused',
      code: 'daily_cap',
    });
    expect(store.run(input('op-2026-11-29-v003'), NOW + 24 * HOUR)).toMatchObject({ state: 'queued' });
  });

  it('checks every part after a problem, counts the problems by code and fails with the first', async () => {
    const bucket = new Bucket();
    const manifest = backup(bucket, 2, 3);
    const parts = manifest.tasks.tables.flatMap((table) => table.parts);
    bucket.objects.delete(at(parts, 1).key);
    const changed = bucket.objects.get(at(parts, 2).key);
    if (changed === undefined) throw new Error('No part');
    changed[changed.length - 1] = (changed[changed.length - 1] ?? 0) ^ 1;
    // A part whose rows the manifest miscounts, the table's sums kept consistent.
    at(at(manifest.tasks.tables, 1).parts, 0).rows += 1;
    at(manifest.tasks.tables, 1).rows += 1;
    bucket.put(PREFIX + MANIFEST, JSON.stringify(manifest));
    const { kv, env, store } = object(bucket);
    kv.put(STATE_KEY, done());
    store.run(input('op-2026-11-28-v004'), NOW);
    await finish(env, kv, NOW);
    expect(store.read('op-2026-11-28-v004', NOW + HOUR)).toMatchObject({
      state: 'failed',
      code: 'part_missing',
      counters: { parts: 6, failed_parts: 3 },
    });
    expect(verifyOps(kv.verify?.last ?? null)).toEqual({
      counters: { backup_verify_at_ms: NOW, backup_verify_ok: 0, backup_verify_backup_at_ms: NOW - 2 * HOUR },
      signals: [
        {
          code: 'backup_verify_failed',
          severity: Severity.WARNING,
          metrics: { part_missing: 1, sha256_mismatch: 1, rows_mismatch: 1 },
        },
      ],
    });
  });

  it("never reads a stored part whose size is not the manifest's into memory", async () => {
    const bucket = new Bucket();
    const entry = at(at(backup(bucket, 1, 1).tasks.tables, 0).parts, 0);
    bucket.put(entry.key, new Uint8Array(entry.bytes + 4096));
    expect(await checkPart(bucket as unknown as R2Bucket, entry)).toBe('sha256_mismatch');
    expect(bucket.buffered).toEqual([]);
    // A part of the manifest's size is read and hashed.
    expect(await checkPart(bucket as unknown as R2Bucket, { ...entry, bytes: entry.bytes + 4096 })).toBe(
      'sha256_mismatch',
    );
    expect(bucket.buffered).toEqual([entry.key]);
  });

  it('fails without its manifest, retries a failed read and ends storage_error after three in a row', async () => {
    const bucket = new Bucket();
    backup(bucket);
    const { kv, env, store } = object(bucket);
    kv.put(STATE_KEY, done());
    store.run(input('op-2026-11-28-v005'), NOW);
    // A failed read is tried again a minute later; an Alarm before then takes no step.
    bucket.failures = 1;
    expect(await runVerify(env, asyncStore(kv), NOW)).toBe(NOW + VERIFY_RETRY_MS);
    expect(await runVerify(env, asyncStore(kv), NOW + 1000)).toBe(NOW + VERIFY_RETRY_MS);
    expect(bucket.reads).toHaveLength(1);
    await finish(env, kv, NOW + VERIFY_RETRY_MS);
    expect(store.read('op-2026-11-28-v005', NOW + HOUR)).toMatchObject({ state: 'succeeded' });

    const next = NOW + 24 * HOUR;
    store.run(input('op-2026-11-29-v006'), next);
    bucket.failures = VERIFY_ERRORS;
    for (let attempt = 0; attempt < VERIFY_ERRORS; attempt++)
      await runVerify(env, asyncStore(kv), next + attempt * VERIFY_RETRY_MS);
    expect(store.read('op-2026-11-29-v006', next + HOUR)).toMatchObject({ state: 'failed', code: 'storage_error' });
    expect(verifyOps(kv.verify?.last ?? null).signals).toEqual([
      { code: 'backup_verify_failed', severity: Severity.WARNING, metrics: { storage_error: 1 } },
    ]);

    const later = NOW + 48 * HOUR;
    bucket.objects.delete(PREFIX + MANIFEST);
    store.run(input('op-2026-11-30-v007'), later);
    await finish(env, kv, later);
    expect(store.read('op-2026-11-30-v007', later + HOUR)).toMatchObject({ state: 'failed', code: 'manifest_missing' });
  });

  it('waits while a backup job runs, and ends backup_unconfigured once a release removed its bucket', async () => {
    const bucket = new Bucket();
    backup(bucket);
    const { kv, env, store } = object(bucket);
    kv.put(STATE_KEY, done());
    store.run(input('op-2026-11-28-v008'), NOW);
    expect(await runVerify(env, asyncStore(kv), NOW, true)).toBe(Infinity);
    expect(bucket.reads).toEqual([]);
    await runVerify({ ...env, BACKUPS: undefined } as unknown as Env, asyncStore(kv), NOW + 1000);
    expect(store.read('op-2026-11-28-v008', NOW + HOUR)).toMatchObject({
      state: 'failed',
      code: 'backup_unconfigured',
    });
  });
});

describe('the refusals', () => {
  it('refuses a target or an until, a missing bucket or backup, a running job and a running verification', () => {
    const bucket = new Bucket();
    backup(bucket);
    const { kv, store } = object(bucket);
    const refused = (runId: string, extra: Record<string, unknown> = {}) => store.run(input(runId, extra), NOW).code;
    expect(refused('op-2026-11-28-r001')).toBe('backup_missing');
    kv.put(STATE_KEY, done({ last_key: '', last_backup_at: null, status: 'never' }));
    expect(refused('op-2026-11-28-r002')).toBe('backup_missing');
    kv.put(STATE_KEY, done());
    expect(refused('op-2026-11-28-r003', { target: 'tasks' })).toBe('invalid_argument');
    expect(refused('op-2026-11-28-r004', { until: '2026-11-29T00:00:00Z' })).toBe('invalid_argument');
    const running = { prefix: 'manual/2026-11-28T115900Z/', run_id: 'op-x', started_at: NOW, planned: true };
    const job = running as unknown as BackupState['job'];
    kv.put(STATE_KEY, done({ job }));
    expect(refused('op-2026-11-28-r005')).toBe('busy');
    kv.put(STATE_KEY, done());
    expect(object(null).store.run(input('op-2026-11-28-r006'), NOW).code).toBe('backup_unconfigured');
    // A verification runs: backup_now waits for it, as a manual backup's cleanup could delete what it checks.
    expect(store.run(input('op-2026-11-28-r007'), NOW)).toMatchObject({ state: 'queued' });
    expect(verifying(kv)).toBe(true);
    const manual = { ...input('op-2026-11-28-r008'), op: 'backup_now', reason: 'backup_stale' };
    expect(store.run(manual, NOW + 21 * HOUR).code).toBe('busy');
  });
});
