/**
 * What a backup of HomeState holds (src/backup.ts) on its real schema in node:sqlite and a bucket in memory
 * (test/backup-fixture.ts): its tables, the ones it leaves out, and its rows in bounded steps. The job, its retries,
 * retention, check and second copy are @ziyixi/backup-kit's, tested there; the workerd suite (test/runtime/backup.test.ts)
 * runs them from the real Alarm. Synthetic rows only.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { BACKUP_STEP_BYTES as STEP_BYTES, LATEST, MANIFEST } from '@ziyixi/backup-kit';
import {
  backupJob as job,
  BACKUP_FORMAT,
  CONTINUE_MS,
  EXCLUDED_TABLES,
  homeBackup,
  SCHEMA_VERSION,
} from '../src/backup.ts';
import {
  MemoryBucket,
  asBackupRows,
  backupJob,
  backupStep as step,
  closeStores,
  dump,
  homeStore,
  json,
  partLines,
  seed,
  type Manifest,
  type Step,
} from './backup-fixture.ts';

const DAY = 86_400_000;
const SLOT = Date.parse('2026-11-28T05:47:00Z');
const PREFIX = 'backups/2026-11-28T054700Z/';
afterEach(closeStores);

/** A backup table's rows, read from its parts (each checked against its hash and row count). */
function tableRows(bucket: MemoryBucket, table: Manifest['tables'][number]): unknown[] {
  const rows: unknown[] = [];
  for (const part of table.parts) rows.push(...partLines(bucket, part).map((line) => JSON.parse(line) as unknown));
  return rows;
}

/** Each step of a job but the last stored at most STEP_BYTES of rows, plus the row that crossed it. */
function expectBoundedSteps(bucket: MemoryBucket, steps: readonly Step[]): void {
  const known = new Set<string>();
  for (const done of steps.slice(0, -1)) {
    const parts = (done.state?.job?.tables ?? [])
      .flatMap((table) => table.parts)
      .filter((part) => !known.has(part.key));
    let bytes = 0;
    let largest = 0;
    for (const part of parts) {
      known.add(part.key);
      for (const line of partLines(bucket, part)) {
        bytes += line.length + 1;
        largest = Math.max(largest, line.length + 1);
      }
    }
    expect(bytes).toBeLessThanOrEqual(STEP_BYTES + largest);
  }
}

describe('the daily job', () => {
  it("takes every table but SQLite's, Cloudflare's and the excluded ones, and writes nothing for an empty store", async () => {
    const store = homeStore();
    const bucket = new MemoryBucket();
    // The guardrails' one-time tokens, the private key of the VPS operations method (src/platform-ops-key.ts), which
    // never leaves HomeState, and the owner's passkeys (src/passkeys.ts): a restore of an older backup must not bring
    // back a removed passkey.
    expect(EXCLUDED_TABLES).toEqual(['ops_tokens', 'platform_ops_key', 'passkey_challenges', 'passkeys']);
    expect(job.storeTables(store.storage.sql).map((table) => table.name)).toEqual([
      'attention_occurrences',
      'canary_runs',
      'guard_applied',
      'item_since',
      'ops_audit',
      'ops_fix_locks',
      'ops_items',
      'ops_requests',
      'ops_rounds',
      'ops_runs',
      'state',
      'status_days',
      'usage_days',
      'usage_windows',
      'website_sync_requests',
    ]);
    // The guardrails' one-time tokens are never data: a store holding only them is empty.
    store.database
      .prepare("INSERT INTO ops_tokens (hash, item, etag, issued_at, expires_at) VALUES ('synthetic', 1, 'i1-a', 0, 1)")
      .run();
    expect(job.storeIsEmpty(store.storage.sql)).toBe(true);
    // Nor does the signing key make a store non-empty: the owner may read (and so make) it before a restore.
    store.database.exec(
      `INSERT INTO platform_ops_key (slot, key_id, public_key, private_key, created_at) VALUES (1, 'home_000000000001', '${'A'.repeat(43)}', 'c3ludGhldGlj', 1)`,
    );
    // A registered passkey does not make a store non-empty: the owner may register one before a restore.
    store.database.exec(
      `INSERT INTO passkeys (credential_id, public_key, sign_count, label, created_at) VALUES ('c3ludGhldGlj', '${'A'.repeat(87)}', 0, 'phone', 1)`,
    );
    expect(job.storeIsEmpty(store.storage.sql)).toBe(true);
    // Nothing without the binding.
    const unbound = homeBackup(store.storage, {});
    await unbound.step(SLOT);
    expect(unbound.report()).toMatchObject({ backup: null, verify: null, copy: { status: 'not_configured' } });
    expect(unbound.due()).toBe(Infinity);
    expect(store.kv.size).toBe(0);
    // The host keeps no ledger of its own here (src/op-queue.ts has Home's): no table of its appears in a backup.
    expect(job.storeTables(store.storage.sql).map((table) => table.name)).not.toContain('op_runs');
    // A store without rows (a new object waiting for its restore) writes no backup and starts no stale clock.
    const empty = await step(store, bucket, SLOT);
    expect(empty.state).toMatchObject({ status: 'never', since: null, job: null, next_run: SLOT + DAY });
    expect(bucket.objects.size).toBe(0);
  });

  it('backs up every table in bounded steps, then writes the manifest, latest.json and the next slot', async () => {
    const store = homeStore();
    const bucket = new MemoryBucket();
    seed(store.database);
    store.database.exec(
      `INSERT INTO platform_ops_key (slot, key_id, public_key, private_key, created_at) VALUES (1, 'home_000000000001', '${'A'.repeat(43)}', 'c3ludGhldGlj', 1)`,
    );
    store.database.exec(
      `INSERT INTO passkeys (credential_id, public_key, sign_count, label, created_at) VALUES ('c3ludGhldGlj', '${'A'.repeat(87)}', 0, 'phone', 1)`,
    );
    const source = dump(store.database);
    // No backup state yet: due at once.
    const backup = homeBackup(store.storage, { BACKUPS: bucket.bucket });
    expect(backup.report().backup).toEqual({ status: 'never', last_backup_at: null, last_key: '', since: null });
    expect(backup.due()).toBe(0);

    const first = await step(store, bucket, SLOT);
    expect(first.due).toBe(SLOT + CONTINUE_MS);
    expect(first.state?.job?.prefix).toBe(PREFIX);
    // The fewest rows first (then by name), so the small tables share the first step.
    expect(first.state?.job?.tables?.map((table) => table.name)).toEqual([
      'ops_fix_locks',
      'ops_requests',
      'ops_rounds',
      'ops_runs',
      'status_days',
      'usage_days',
      'usage_windows',
      'guard_applied',
      'website_sync_requests',
      'ops_audit',
      'ops_items',
      'item_since',
      'state',
      'attention_occurrences',
      'canary_runs',
    ]);
    expect(backup.report().backup?.status).toBe('running');
    // Rows written after the plan are not in this backup.
    store.database.prepare("INSERT INTO website_sync_requests (request_id, at, answer) VALUES ('late', 1, '{}')").run();
    const steps = [first, ...(await backupJob(store, bucket, first.due))];
    expect(steps.length).toBeGreaterThan(2);
    expectBoundedSteps(bucket, steps);
    const last = steps.at(-1);
    expect(last?.at).toBe(SLOT + (steps.length - 1) * CONTINUE_MS);
    expect(last?.state).toMatchObject({
      status: 'ok',
      last_backup_at: last?.at,
      last_key: PREFIX,
      failed_jobs: 0,
      job: null,
      since: SLOT,
    });
    expect(last?.due).toBe(SLOT + DAY);
    expect(json(bucket, LATEST)).toEqual({ key: PREFIX });

    const manifest = json<Manifest>(bucket, `${PREFIX}${MANIFEST}`);
    expect(manifest).toMatchObject({
      format: BACKUP_FORMAT,
      schema_version: SCHEMA_VERSION,
      started_at: '2026-11-28T05:47:00Z',
      excluded: { tables: ['ops_tokens', 'platform_ops_key', 'passkey_challenges', 'passkeys'] },
    });
    expect(manifest.tables.map((table) => table.name)).toEqual(
      Object.keys(source).filter((name) => name !== '_cf_KV' && !EXCLUDED_TABLES.includes(name)),
    );
    for (const table of manifest.tables) {
      expect(table.sql).toMatch(new RegExp(`^CREATE TABLE ${table.name} `));
      // The AUTOINCREMENT table's sequence: the item numbers it handed out.
      expect(table.sequence, table.name).toBe(table.name === 'ops_items' ? 5 : null);
      const rows = tableRows(bucket, table);
      expect(rows, table.name).toEqual(asBackupRows(source[table.name] ?? []));
      expect(table.rows).toBe(rows.length);
      expect(table.bytes).toBe(table.parts.reduce((sum, part) => sum + part.bytes, 0));
    }
    expect(manifest.tables.find((table) => table.name === 'canary_runs')?.parts.length).toBeGreaterThan(1);
    // Not due again before the next slot.
    expect((await step(store, bucket, SLOT + DAY - 1)).state?.job).toBeNull();
  });
});
