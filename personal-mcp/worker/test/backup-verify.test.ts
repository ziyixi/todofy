/**
 * Personal MCP's backup_verify (src/backup-verify.ts, src/op-runs.ts) in Node: the manifest's own checks over its tables
 * and its KV family, a run's bounded steps over the store's KV and a bucket in memory, the refusals in their order, the
 * run's end in the ledger with its counters, and what Ops reports. test/runtime/ops.test.ts runs it on a real backup in
 * workerd. Synthetic values only.
 */
import { createHash } from 'node:crypto';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { gzipSync } from 'node:zlib';
import { Severity } from '@ziyixi/proto/ops/v1/ops_pb';
import { expect, it } from 'vitest';
import { BACKUP_FORMAT, BACKUP_KEY, MANIFEST, STATE_KEYS, VERIFY_KEY, type BackupStorage } from '../src/backup.ts';
import {
  checkPart,
  CONTINUE_MS,
  manifestParts,
  MAX_MANIFEST_BYTES,
  MAX_PARTS,
  runVerify,
  startVerify,
  STEP_BYTES,
  VERIFY_ERRORS,
  VERIFY_RETRY_MS,
  verifyDue,
  verifyOps,
  type VerifyEnd,
  type VerifyResult,
} from '../src/backup-verify.ts';
import { OPERATION_TABLE, OpRunStore, verifyRefusal, type VerifyFacts } from '../src/op-runs.ts';

const NOW = Date.parse('2026-11-28T12:00:00Z');
const DAY = 86_400_000;
const PREFIX = 'backups/2026-11-28T052300Z/';
const sha = (data: Uint8Array) => createHash('sha256').update(data).digest('hex');

/** A gzip part of `rows` lines and its manifest entry. */
function part(key: string, rows: number) {
  const data = new Uint8Array(
    gzipSync(`${Array.from({ length: rows }, (_, row) => JSON.stringify([row + 1, 'x'])).join('\n')}\n`),
  );
  return { data, entry: { key, rows, bytes: data.byteLength, sha256: sha(data) } };
}
function manifest() {
  const a = part(`${PREFIX}tables/a/00001.ndjson.gz`, 3);
  const b = part(`${PREFIX}tables/b/00001.ndjson.gz`, 2);
  const kv = part(`${PREFIX}kv/00001.ndjson.gz`, 4);
  return {
    parts: [a, b, kv],
    document: {
      format: BACKUP_FORMAT,
      schema_version: 2,
      trigger: 'scheduled',
      tables: [a, b].map(({ entry }, index) => ({
        name: `t${String(index)}`,
        rows: entry.rows,
        bytes: entry.bytes,
        parts: [entry],
      })),
      kv: { rows: kv.entry.rows, bytes: kv.entry.bytes, parts: [kv.entry] },
    },
  };
}

it('lists the parts of every table and of the KV keys, and names what is wrong with a manifest', () => {
  const { document, parts } = manifest();
  expect(manifestParts(JSON.stringify(document), PREFIX)).toEqual(parts.map((item) => item.entry));
  const broken = (change: (copy: ReturnType<typeof manifest>['document']) => void) => {
    const copy = structuredClone(document);
    change(copy);
    return manifestParts(JSON.stringify(copy), PREFIX);
  };
  expect(manifestParts('[', PREFIX)).toBe('manifest_invalid');
  expect(
    broken((copy) => {
      copy.format = 'home-backup-v1';
    }),
  ).toBe('manifest_invalid');
  expect(
    broken((copy) => {
      copy.kv.rows += 1;
    }),
  ).toBe('manifest_invalid');
  expect(
    broken((copy) => {
      copy.kv.parts = [];
    }),
  ).toBe('manifest_invalid');
  expect(
    broken((copy) => {
      const [first] = copy.tables;
      if (first) first.bytes -= 1;
    }),
  ).toBe('manifest_invalid');
  const entry = parts[0]?.entry;
  if (entry === undefined) throw new Error('No part');
  expect(
    broken((copy) => {
      const [first] = copy.tables;
      if (first) first.parts = [{ ...entry, key: 'latest.json' }];
    }),
  ).toBe('manifest_invalid');
  const many = Array.from({ length: MAX_PARTS + 1 }, (_, index) => ({
    key: `${PREFIX}tables/a/${String(index)}`,
    rows: 0,
    bytes: 0,
    sha256: '0'.repeat(64),
  }));
  expect(manifestParts(JSON.stringify({ ...document, tables: [{ rows: 0, bytes: 0, parts: many }] }), PREFIX)).toBe(
    'too_many_parts',
  );
});

it("checks a part's presence, size, SHA-256 and rows", async () => {
  const { parts } = manifest();
  const [first] = parts;
  if (!first) throw new Error('No part');
  const objects = new Map([[first.entry.key, first.data]]);
  let buffered = 0;
  const bucket = {
    get: (key: string) => {
      const data = objects.get(key);
      return Promise.resolve(
        data === undefined
          ? null
          : {
              size: data.byteLength,
              body: new Blob([data.slice()]).stream(),
              arrayBuffer: () => {
                buffered += 1;
                return Promise.resolve(data.slice().buffer);
              },
            },
      );
    },
  } as unknown as R2Bucket;
  expect(await checkPart(bucket, first.entry)).toBeNull();
  expect(await checkPart(bucket, { ...first.entry, key: `${PREFIX}tables/a/00009.ndjson.gz` })).toBe('part_missing');
  expect(await checkPart(bucket, { ...first.entry, sha256: '0'.repeat(64) })).toBe('sha256_mismatch');
  // A part of another size than the manifest's is never read into memory.
  const read = buffered;
  expect(await checkPart(bucket, { ...first.entry, bytes: first.entry.bytes + 1 })).toBe('sha256_mismatch');
  expect(buffered).toBe(read);
  expect(await checkPart(bucket, { ...first.entry, rows: 4 })).toBe('rows_mismatch');
  // Its state is the store's own: no backup holds it and no restore writes it.
  expect(STATE_KEYS).toContain(VERIFY_KEY);
});

/** The store's KV over a Map, copying values as storage does. */
function kvStorage(): BackupStorage {
  const values = new Map<string, unknown>();
  return {
    kv: {
      get: (key: string) => structuredClone(values.get(key)),
      put: (key: string, value: unknown) => {
        values.set(key, structuredClone(value));
      },
    },
    transactionSync: <T>(closure: () => T) => closure(),
  } as unknown as BackupStorage;
}
/** A bucket of `objects` that records every key it reads; `sizes` reports another stored size, `failures` fails gets. */
function readBucket(objects: ReadonlyMap<string, Uint8Array>, sizes: ReadonlyMap<string, number> = new Map()) {
  const reads: string[] = [];
  const control = { failures: 0 };
  const bucket = {
    get: (key: string) => {
      reads.push(key);
      if (control.failures > 0) {
        control.failures -= 1;
        return Promise.reject(new Error('Synthetic R2 failure'));
      }
      const data = objects.get(key);
      return Promise.resolve(
        data === undefined
          ? null
          : {
              size: sizes.get(key) ?? data.byteLength,
              body: new Blob([data.slice()]).stream(),
              arrayBuffer: () => Promise.resolve(data.slice().buffer),
              text: () => Promise.resolve(new TextDecoder().decode(data)),
            },
      );
    },
  } as unknown as R2Bucket;
  return { bucket, reads, control };
}

it('steps a run within its bounds: held, the bytes a step reads, failed reads, and a manifest too large to read', async () => {
  const storage = kvStorage();
  const backedUp = { last_key: PREFIX, last_backup_at: NOW - 3_600_000, job: null };
  storage.kv.put(BACKUP_KEY, backedUp);
  const ended: VerifyEnd[] = [];
  const record = (end: VerifyEnd) => {
    ended.push(end);
  };
  // Two parts the manifest says hold 9 MiB each (eight bytes stand in for each): together they pass STEP_BYTES.
  const big = 9 << 20;
  expect(2 * big).toBeGreaterThan(STEP_BYTES);
  const first = { key: `${PREFIX}tables/a/00001.ndjson.gz`, rows: 1, bytes: big, sha256: 'a'.repeat(64) };
  const second = { ...first, key: `${PREFIX}tables/b/00001.ndjson.gz` };
  const document = {
    format: BACKUP_FORMAT,
    schema_version: 2,
    trigger: 'scheduled',
    kv: { rows: 0, bytes: 0, parts: [] },
    tables: [first, second].map((entry, index) => ({ name: `t${String(index)}`, rows: 1, bytes: big, parts: [entry] })),
  };
  const objects = new Map([
    [`${PREFIX}${MANIFEST}`, new TextEncoder().encode(JSON.stringify(document))],
    [first.key, new Uint8Array(8)],
    [second.key, new Uint8Array(8)],
  ]);
  const { bucket, reads, control } = readBucket(objects);
  startVerify(storage, 'op-2026-11-28-v0000003', NOW);
  // Held by a backup job: no step, no read.
  await runVerify(storage, bucket, NOW, true, record);
  expect(reads).toEqual([]);
  // A step reads the manifest and as many parts as STEP_BYTES holds, at least one.
  await runVerify(storage, bucket, NOW, false, record);
  expect(reads).toEqual([`${PREFIX}${MANIFEST}`, first.key]);
  expect(ended).toEqual([]);
  await runVerify(storage, bucket, NOW + CONTINUE_MS, false, record);
  expect(reads.slice(2)).toEqual([`${PREFIX}${MANIFEST}`, second.key]);
  expect(ended).toEqual([
    {
      runId: 'op-2026-11-28-v0000003',
      succeeded: false,
      code: 'sha256_mismatch',
      counters: { parts: 2, rows: 2, bytes: 2 * big, failed_parts: 2 },
      countsOnFailure: true,
    },
  ]);

  // Failed reads are tried again VERIFY_RETRY_MS later, an Alarm before then reads nothing, and VERIFY_ERRORS in a row
  // end the run storage_error.
  startVerify(storage, 'op-2026-11-29-v0000004', NOW + DAY);
  control.failures = VERIFY_ERRORS;
  const before = reads.length;
  for (let attempt = 0; attempt < VERIFY_ERRORS; attempt++) {
    await runVerify(storage, bucket, NOW + DAY + attempt * VERIFY_RETRY_MS - 1, false, record);
    await runVerify(storage, bucket, NOW + DAY + attempt * VERIFY_RETRY_MS, false, record);
  }
  expect(reads.length - before).toBe(VERIFY_ERRORS);
  expect(ended.at(-1)).toEqual({
    runId: 'op-2026-11-29-v0000004',
    succeeded: false,
    code: 'storage_error',
    counters: { parts: 0, rows: 0, bytes: 0, failed_parts: 0 },
    countsOnFailure: true,
  });

  // A manifest larger than MAX_MANIFEST_BYTES is not read, and no part is.
  const large = readBucket(objects, new Map([[`${PREFIX}${MANIFEST}`, MAX_MANIFEST_BYTES + 1]]));
  startVerify(storage, 'op-2026-11-30-v0000005', NOW + 2 * DAY);
  await runVerify(storage, large.bucket, NOW + 2 * DAY, false, record);
  expect(large.reads).toEqual([`${PREFIX}${MANIFEST}`]);
  expect(ended.at(-1)).toMatchObject({ runId: 'op-2026-11-30-v0000005', succeeded: false, code: 'manifest_invalid' });

  // While a backup job holds a run, the backup's own next step alone arms the Alarm; without the bucket the run is due,
  // to end backup_unconfigured.
  startVerify(storage, 'op-2026-12-01-v0000006', NOW + 3 * DAY);
  expect(verifyDue(storage, bucket)).toBe(NOW + 3 * DAY);
  storage.kv.put(BACKUP_KEY, { ...backedUp, job: { next_at: NOW + 3 * DAY + 60_000 } });
  expect(verifyDue(storage, bucket)).toBe(Infinity);
  expect(verifyDue(storage, undefined)).toBe(NOW + 3 * DAY);
});

it('refuses in order, and records a run that failed with what it checked', () => {
  const facts: VerifyFacts = {
    configured: true,
    backup: { last_key: PREFIX, last_backup_at: NOW - 3_600_000 },
    active: false,
  };
  expect(verifyRefusal({ target: 'synthetic' }, facts, 0)).toBe('invalid_argument');
  expect(verifyRefusal({}, { ...facts, configured: false }, 0)).toBe('backup_unconfigured');
  expect(verifyRefusal({}, { ...facts, backup: null }, 0)).toBe('backup_missing');
  expect(verifyRefusal({}, facts, OPERATION_TABLE.backup_verify.perUtcDay)).toBe('daily_cap');
  expect(verifyRefusal({}, { ...facts, active: true }, 0)).toBe('busy');
  expect(verifyRefusal({}, facts, 0)).toBeNull();

  const database = new DatabaseSync(':memory:');
  const sql = {
    exec(query: string, ...bindings: SQLInputValue[]) {
      const statement = database.prepare(query);
      const rows = statement.columns().length === 0 ? (statement.run(...bindings), []) : statement.all(...bindings);
      return { toArray: () => rows, one: () => rows[0] };
    },
  } as unknown as SqlStorage;
  const started: string[] = [];
  const backupNow = {
    facts: () => ({ configured: true, empty: false, active: false, lastComplete: null }),
    start: () => undefined,
    progress: () => null,
  };
  const store = new OpRunStore({ sql, transactionSync: <T>(closure: () => T) => closure() }, backupNow, {
    facts: () => facts,
    start: (runId) => {
      started.push(runId);
    },
    progress: () => 'queued',
  });
  const input = {
    run_id: 'op-2026-11-28-v0000001',
    op: 'backup_verify',
    target: null,
    until: null,
    reason: 'owner_question',
    via: 'agent',
  };
  expect(store.run(input, NOW)).toMatchObject({ state: 'queued', op: 'backup_verify' });
  expect(started).toEqual(['op-2026-11-28-v0000001']);
  store.finishRun(
    {
      runId: input.run_id,
      succeeded: false,
      code: 'part_missing',
      counters: { parts: 9, rows: 90, bytes: 900, failed_parts: 1 },
      countsOnFailure: true,
    },
    NOW + 60_000,
  );
  expect(store.read(input.run_id, NOW + 120_000)).toMatchObject({
    state: 'failed',
    code: 'part_missing',
    counters: { parts: 9, rows: 90, bytes: 900, failed_parts: 1 },
  });
  // Without a verification host (backup_now's ledger alone), the operation is unknown.
  const alone = new OpRunStore({ sql, transactionSync: <T>(closure: () => T) => closure() }, backupNow);
  expect(alone.run({ ...input, run_id: 'op-2026-11-28-v0000002' }, NOW)).toMatchObject({
    state: 'refused',
    code: 'unknown_op',
  });
  database.close();
});

it("reports the last verification's time, outcome and backup, and backup_verify_failed with each problem's count", () => {
  const passed: VerifyResult = {
    run_id: 'op-2026-11-28-v0000001',
    prefix: PREFIX,
    backup_at: NOW - 7_200_000,
    started_at: NOW - 60_000,
    finished_at: NOW,
    counters: { parts: 3, rows: 9, bytes: 300, failed_parts: 0 },
    failures: {},
    code: null,
  };
  expect(verifyOps(null)).toEqual({ counters: {}, signals: [] });
  expect(verifyOps(passed)).toEqual({
    counters: { backup_verify_at_ms: NOW, backup_verify_ok: 1, backup_verify_backup_at_ms: NOW - 7_200_000 },
    signals: [],
  });
  expect(verifyOps({ ...passed, code: 'storage_error', failures: { storage_error: 1 } })).toEqual({
    counters: { backup_verify_at_ms: NOW, backup_verify_ok: 0, backup_verify_backup_at_ms: NOW - 7_200_000 },
    signals: [{ code: 'backup_verify_failed', severity: Severity.WARNING, metrics: { storage_error: 1 } }],
  });
});
