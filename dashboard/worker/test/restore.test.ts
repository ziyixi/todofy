/**
 * The restore (src/restore.ts) of HomeState backups (src/backup.ts) on the real schema in node:sqlite and a bucket in
 * memory (test/backup-fixture.ts): its refusals, a round trip row for row into an empty store with the attention sequence
 * moved past the backup's, failed steps repeated without duplicates, a failed restore resumed, a failed verification,
 * HomeState's refusals while a restore runs (a refresh queued behind its start among them), ticks without an R2 or
 * BackupObjects call (arming a lost Alarm, or one armed later than the second copy's next step), and GetBackupStatus's
 * answer. The workerd suite (test/runtime/backup.test.ts) restores through the real Worker.
 */
import { gzipSync } from 'node:zlib';
import { FAILED_RETRY_MS, PULL_KEY, type BackupObjects, type CopyState, type PullState } from '@ziyixi/backup-copy';
import { FakeBackupObjects } from '@ziyixi/backup-copy/testing';
import { BackupStatusSchema } from '@ziyixi/proto/common/backup/v1/backup_pb';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  BACKUP_FORMAT,
  BACKUP_KEY,
  CONTINUE_MS,
  LATEST,
  MANIFEST,
  SCHEMA_VERSION,
  SECOND_COPY_KEY,
  sha256Hex,
  storeIsEmpty,
  type BackupState,
} from '../src/backup.ts';
import type { Env } from '../src/env.ts';
import {
  ATTENTION_SEQUENCE_GAP,
  DRILL_OBJECT,
  ITEM_NUMBER_GAP,
  RESTORE_MAX_ERRORS,
  RESTORE_RETRY_MS,
  RESTORE_RUNNING,
  backupStatusView,
  drillRecord,
  restoreState,
  restoreStep,
  restoreUnfinished,
  startRestore,
  type DrillRecord,
} from '../src/restore.ts';
import { DRILL_KEY, DRILL_POLL_MS } from '@ziyixi/backup-kit';
import { drillConditions } from '../src/backup.ts';
import { runSecondCopy, secondCopyFacts } from '../src/second-copy.ts';
import { HOME_OBJECT, HomeState, migrateCanaryId, SCHEMA } from '../src/state.ts';
import {
  MemoryBucket,
  backupJob,
  closeStores,
  dump,
  homeStore,
  json,
  seed,
  type Manifest,
  type SqliteStore,
} from './backup-fixture.ts';
import { expectWire } from './wire-conformance.ts';

const SLOT = Date.parse('2026-11-28T05:47:00Z');
const PREFIX = 'backups/2026-11-28T054700Z/';
/** A synthetic AUTOINCREMENT table: a restore keeps its sequence at least at the backup's (ops_items' moves on further). */
const AUDIT = 'CREATE TABLE audit (id INTEGER PRIMARY KEY AUTOINCREMENT, note TEXT NOT NULL)';
afterEach(closeStores);

/** A seeded store with its backup in a bucket. */
async function backedUp(
  runs = 50,
  extra: readonly string[] = [],
): Promise<{ source: SqliteStore; bucket: MemoryBucket }> {
  const source = homeStore(extra);
  seed(source.database, runs);
  const bucket = new MemoryBucket();
  const steps = await backupJob(source, bucket, SLOT);
  expect(steps.at(-1)?.state?.status).toBe('ok');
  return { source, bucket };
}

/** Steps the restore until it ends; answers the number of steps. */
async function restoreAll(store: SqliteStore, bucket: MemoryBucket): Promise<number> {
  for (let index = 1; index <= 20; index++)
    if ((await restoreStep(store.storage, bucket.bucket, SLOT)) === null) return index;
  throw new Error('The restore did not end');
}

describe('refusals', () => {
  it('needs a valid name, an empty store, a bucket and a complete backup of a schema this release has', async () => {
    const { source, bucket } = await backedUp();
    const target = homeStore();
    expect(await startRestore(target.storage, bucket.bucket, '../escape/', SLOT)).toEqual({
      ok: false,
      code: 'invalid_backup',
    });
    expect(await startRestore(target.storage, undefined, '', SLOT)).toEqual({ ok: false, code: 'backup_not_found' });
    expect(await startRestore(source.storage, bucket.bucket, PREFIX, SLOT)).toEqual({
      ok: false,
      code: 'store_not_empty',
    });
    expect(await startRestore(target.storage, bucket.bucket, 'backups/2020-01-01T000000Z/', SLOT)).toEqual({
      ok: false,
      code: 'backup_not_found',
    });
    expect(await startRestore(target.storage, new MemoryBucket().bucket, '', SLOT)).toEqual({
      ok: false,
      code: 'backup_not_found',
    });
    const manifest = json<Manifest>(bucket, `${PREFIX}${MANIFEST}`);
    const variants: [string, unknown][] = [
      ['2020-01-02T000000Z', { ...manifest, schema_version: SCHEMA_VERSION + 1 }],
      ['2020-01-03T000000Z', { ...manifest, format: 'personal-mcp-backup-v1' }],
      ['2020-01-04T000000Z', { ...manifest, tables: [{ ...manifest.tables[0], name: 'unknown_table' }] }],
      [
        '2020-01-05T000000Z',
        { ...manifest, tables: [{ ...manifest.tables[0], columns: ['rowid', 'unknown_column'] }] },
      ],
      // A part outside its own backup.
      ['2020-01-06T000000Z', manifest],
      ['2020-01-07T000000Z', { ...manifest, created_at: 'yesterday' }],
    ];
    for (const [at, changed] of variants) {
      await bucket.put(`backups/${at}/${MANIFEST}`, JSON.stringify(changed));
      expect(await startRestore(target.storage, bucket.bucket, `backups/${at}/`, SLOT), at).toEqual({
        ok: false,
        code: 'backup_unsupported',
      });
    }
    await bucket.put(`backups/2020-01-08T000000Z/${MANIFEST}`, 'not json');
    expect(await startRestore(target.storage, bucket.bucket, 'backups/2020-01-08T000000Z/', SLOT)).toEqual({
      ok: false,
      code: 'backup_unsupported',
    });
    // Another call that writes while the manifest is read wins: the store is no longer empty, and nothing starts.
    const racing = Object.create(bucket) as MemoryBucket;
    racing.get = (key: string) => {
      target.database.prepare("INSERT OR IGNORE INTO item_since (key, since) VALUES ('racing', 1)").run();
      return bucket.get(key);
    };
    expect(await startRestore(target.storage, racing.bucket, PREFIX, SLOT)).toEqual({
      ok: false,
      code: 'store_not_empty',
    });
    expect(restoreState(target.storage)).toBeUndefined();
  });

  it('refuses a manifest that lists a table a backup leaves out, or one the store lacks, with its parts in place', async () => {
    const { bucket } = await backedUp();
    const target = homeStore();
    // Registered on the new store before its restore: the store is still empty.
    target.database.exec(
      `INSERT INTO passkeys (credential_id, public_key, sign_count, label, created_at) VALUES ('dGFyZ2V0', '${'A'.repeat(87)}', 0, 'phone', 1)`,
    );
    const manifest = json<Manifest>(bucket, `${PREFIX}${MANIFEST}`);
    const crafted: [string, string[]][] = [
      ['passkeys', ['rowid', 'credential_id', 'public_key', 'sign_count', 'label', 'created_at', 'last_used_at']],
      [
        'passkey_challenges',
        [
          'rowid',
          'challenge_hash',
          'ceremony',
          'purpose',
          'issued_at',
          'expires_at',
          'used_at',
          'credential_id',
          'proof_hash',
          'proof_expires_at',
          'proof_used_at',
        ],
      ],
      ['unknown_table', ['rowid', 'note']],
    ];
    // Each manifest stays under the backup's own prefix with every part inside it, so only the table check can refuse it.
    for (const [name, columns] of crafted) {
      const part = { key: `${PREFIX}${name}-00000.ndjson.gz`, rows: 1, bytes: 64, sha256: '0'.repeat(64) };
      const table = { name, sql: '', columns, max_rowid: 1, sequence: null, rows: 1, bytes: 64, parts: [part] };
      await bucket.put(`${PREFIX}${MANIFEST}`, JSON.stringify({ ...manifest, tables: [...manifest.tables, table] }));
      expect(await startRestore(target.storage, bucket.bucket, PREFIX, SLOT), name).toEqual({
        ok: false,
        code: 'backup_unsupported',
      });
    }
    expect(restoreState(target.storage)).toBeUndefined();
    expect(target.database.prepare('SELECT credential_id FROM passkeys').all()).toEqual([
      { credential_id: 'dGFyZ2V0' },
    ]);
    // The manifest as the backup wrote it starts.
    await bucket.put(`${PREFIX}${MANIFEST}`, JSON.stringify(manifest));
    expect(await startRestore(target.storage, bucket.bucket, PREFIX, SLOT)).toEqual({ ok: true });
  });
});

describe('a restore', () => {
  it('leaves the VPS signing key out: the target keeps its own, and no backup brings one in', async () => {
    const key = (keyId: string) =>
      `INSERT INTO platform_ops_key (slot, key_id, public_key, private_key, created_at) VALUES (1, '${keyId}', '${'A'.repeat(43)}', 'c3ludGhldGlj', 1)`;
    const source = homeStore();
    seed(source.database, 50);
    source.database.exec(key('home_00000000000a'));
    const bucket = new MemoryBucket();
    const steps = await backupJob(source, bucket, SLOT);
    const prefix = steps.at(-1)?.state?.last_key ?? '';
    const manifest = json<Manifest>(bucket, `${prefix}${MANIFEST}`);
    expect(manifest.tables.map((table) => table.name)).not.toContain('platform_ops_key');
    // Made on the new store before its restore (the owner read its public key): the store is still empty.
    const target = homeStore();
    target.database.exec(key('home_00000000000b'));
    // A manifest that names the table anyway is refused, its part inside the backup's own prefix.
    const crafted = 'backups/2020-01-09T000000Z/';
    const part = {
      key: `${crafted}tables/platform_ops_key/00000.ndjson.gz`,
      rows: 1,
      bytes: 1,
      sha256: '0'.repeat(64),
    };
    await bucket.put(
      `${crafted}${MANIFEST}`,
      JSON.stringify({
        ...manifest,
        tables: [
          ...manifest.tables.map((table) => ({ ...table, parts: [] })),
          {
            name: 'platform_ops_key',
            columns: ['rowid', 'slot', 'key_id', 'public_key', 'private_key', 'created_at'],
            rows: 1,
            sequence: null,
            parts: [part],
          },
        ],
      }),
    );
    expect(await startRestore(target.storage, bucket.bucket, crafted, SLOT)).toEqual({
      ok: false,
      code: 'backup_unsupported',
    });
    expect(await startRestore(target.storage, bucket.bucket, prefix, SLOT)).toEqual({ ok: true });
    await restoreAll(target, bucket);
    expect(restoreState(target.storage)?.phase).toBe('done');
    expect(target.database.prepare('SELECT key_id FROM platform_ops_key').all()).toEqual([
      { key_id: 'home_00000000000b' },
    ]);
  });

  it('leaves the passkeys out: the target keeps its own, and no backup brings one back', async () => {
    const passkey = (id: string) =>
      `INSERT INTO passkeys (credential_id, public_key, sign_count, label, created_at) VALUES ('${id}', '${'A'.repeat(87)}', 0, 'phone', 1)`;
    const source = homeStore();
    seed(source.database, 50);
    // A passkey the owner may have removed since this backup.
    source.database.exec(passkey('c291cmNl'));
    const bucket = new MemoryBucket();
    const steps = await backupJob(source, bucket, SLOT);
    const prefix = steps.at(-1)?.state?.last_key ?? '';
    expect(json<Manifest>(bucket, `${prefix}${MANIFEST}`).tables.map((table) => table.name)).not.toContain('passkeys');
    // Registered on the new store before its restore: the store is still empty.
    const target = homeStore();
    target.database.exec(passkey('dGFyZ2V0'));
    expect(await startRestore(target.storage, bucket.bucket, '', SLOT)).toEqual({ ok: true });
    await restoreAll(target, bucket);
    expect(restoreState(target.storage)?.phase).toBe('done');
    expect(target.database.prepare('SELECT credential_id FROM passkeys').all()).toEqual([
      { credential_id: 'dGFyZ2V0' },
    ]);
  });

  it('fills an empty store row for row from the newest backup, and moves the attention sequence past the backup', async () => {
    const { source, bucket } = await backedUp(1200, [AUDIT]);
    // Not part of the seed: an AUTOINCREMENT table whose sequence is past its last row.
    source.database.exec(
      "INSERT INTO audit (note) VALUES ('a'), ('b'); UPDATE sqlite_sequence SET seq = 41 WHERE name = 'audit'",
    );
    // An occurrence numbered past the stored head, as a defensive check of the bump.
    source.database.exec("UPDATE attention_occurrences SET occurrence_seq = 9 WHERE key = 'key-7'");
    const steps = await backupJob(source, bucket, SLOT + 86_400_000);
    const prefix = steps.at(-1)?.state?.last_key ?? '';
    expect(json(bucket, LATEST)).toEqual({ key: prefix });
    const expected = dump(source.database);

    const target = homeStore([AUDIT]);
    expect(await startRestore(target.storage, bucket.bucket, '', SLOT)).toEqual({ ok: true });
    expect(restoreUnfinished(target.storage)).toBe(true);
    expect(restoreState(target.storage)).toMatchObject({
      backup: prefix,
      phase: 'running',
      next: { table: 0, part: 0 },
    });
    // Repeating the call resumes the same restore; another backup is refused while it is unfinished.
    expect(await startRestore(target.storage, bucket.bucket, '', SLOT)).toEqual({ ok: true });
    expect(await startRestore(target.storage, bucket.bucket, prefix, SLOT)).toEqual({ ok: true });
    expect(await startRestore(target.storage, bucket.bucket, PREFIX, SLOT)).toEqual({
      ok: false,
      code: 'restore_running',
    });

    expect(await restoreAll(target, bucket)).toBeGreaterThan(1);
    const state = restoreState(target.storage);
    expect(state).toMatchObject({ phase: 'done', error_code: '', finished_at: SLOT });
    expect(state?.verification?.every((item) => item.ok)).toBe(true);
    expect(restoreUnfinished(target.storage)).toBe(false);
    // The backup's own state starts over: the restored store backs itself up at once.
    expect(target.kv.has(BACKUP_KEY)).toBe(false);

    const restored = dump(target.database);
    const head = 9 + ATTENTION_SEQUENCE_GAP;
    const sequenceRow = (rows: unknown[][] | undefined) => rows?.find((row) => row[1] === 'attention_sequence');
    expect(sequenceRow(restored.state)?.slice(0, 3)).toEqual([
      sequenceRow(expected.state)?.[0],
      'attention_sequence',
      String(head),
    ]);
    expect(sequenceRow(restored.state)?.[3]).toBe(SLOT);
    const others = (rows: unknown[][] | undefined) => rows?.filter((row) => row[1] !== 'attention_sequence');
    expect({ ...restored, state: others(restored.state) }).toEqual({ ...expected, state: others(expected.state) });
    expect(target.database.prepare("SELECT seq FROM sqlite_sequence WHERE name = 'audit'").get()).toEqual({ seq: 41 });
    // The item numbers move past the backup's by their gap: no M-<n> the lost store handed out comes back.
    expect(target.database.prepare("SELECT seq FROM sqlite_sequence WHERE name = 'ops_items'").get()).toEqual({
      seq: 5 + ITEM_NUMBER_GAP,
    });
  });

  it('moves the item numbers past the gap even when the backup holds no item', async () => {
    const source = homeStore();
    seed(source.database, 5);
    source.database.exec("DELETE FROM ops_items; DELETE FROM sqlite_sequence WHERE name = 'ops_items'");
    const bucket = new MemoryBucket();
    expect((await backupJob(source, bucket, SLOT)).at(-1)?.state?.status).toBe('ok');
    const target = homeStore();
    expect(await startRestore(target.storage, bucket.bucket, '', SLOT)).toEqual({ ok: true });
    await restoreAll(target, bucket);
    expect(restoreState(target.storage)?.phase).toBe('done');
    const next = target.database
      .prepare(
        `INSERT INTO ops_items (app, code, object, severity, state, etag, signature, active, first_seen, opened_at,
      last_seen, state_at, attempts, evidence) VALUES ('watch', 'backup_stale', '', 'critical', 'new', 'i1', '[]', 1, 0, 0, 0, 0, '[]', '{}') RETURNING number`,
      )
      .get();
    expect(next).toEqual({ number: ITEM_NUMBER_GAP + 1 });
  });

  it('restores a version-1 backup, made before the inbox, with the inbox empty and its numbers past the gap', async () => {
    const { source, bucket } = await backedUp(5);
    const manifest = json<Manifest>(bucket, `${PREFIX}${MANIFEST}`);
    const inbox = ['ops_items', 'ops_audit'];
    await bucket.put(
      `${PREFIX}${MANIFEST}`,
      JSON.stringify({
        ...manifest,
        schema_version: 1,
        tables: manifest.tables.filter((table) => !inbox.includes(table.name)),
      }),
    );
    const target = homeStore();
    expect(await startRestore(target.storage, bucket.bucket, PREFIX, SLOT)).toEqual({ ok: true });
    await restoreAll(target, bucket);
    const state = restoreState(target.storage);
    expect(state).toMatchObject({ phase: 'done', schema_version: 1, error_code: '' });
    expect(state?.verification?.map((table) => table.name).filter((name) => inbox.includes(name))).toEqual([]);
    const restored = dump(target.database);
    const expected = dump(source.database);
    expect(restored.ops_items).toEqual([]);
    expect(restored.ops_audit).toEqual([]);
    expect(restored.canary_runs).toEqual(expected.canary_runs);
    expect(target.database.prepare("SELECT seq FROM sqlite_sequence WHERE name = 'ops_items'").get()).toEqual({
      seq: ITEM_NUMBER_GAP,
    });
  });

  it('restores a version-2 backup, made before the guardrails, with their tables empty', async () => {
    const { source, bucket } = await backedUp(5);
    const manifest = json<Manifest>(bucket, `${PREFIX}${MANIFEST}`);
    const guardrails = ['ops_rounds', 'ops_runs', 'ops_requests', 'ops_fix_locks'];
    await bucket.put(
      `${PREFIX}${MANIFEST}`,
      JSON.stringify({
        ...manifest,
        schema_version: 2,
        tables: manifest.tables.filter((table) => !guardrails.includes(table.name)),
      }),
    );
    const target = homeStore();
    expect(await startRestore(target.storage, bucket.bucket, PREFIX, SLOT)).toEqual({ ok: true });
    await restoreAll(target, bucket);
    expect(restoreState(target.storage)).toMatchObject({ phase: 'done', schema_version: 2, error_code: '' });
    const restored = dump(target.database);
    for (const table of guardrails) expect(restored[table], table).toEqual([]);
    expect(restored.ops_items).toEqual(dump(source.database).ops_items);
  });

  it('restores a backup of a store made before 2026-10-05, whose canary_runs still has the unused canary_id', async () => {
    // Such a store's canary_runs, production's included: the earlier CREATE, then the v2 views' ALTER added the column last.
    const current = SCHEMA.find((statement) => statement.includes('CREATE TABLE IF NOT EXISTS canary_runs')) ?? '';
    const before = current.replace(/,\s*canary_id TEXT NOT NULL DEFAULT 'mail-todofy'/, '');
    expect(before).not.toBe(current);
    const source = homeStore();
    source.database.exec('DROP TABLE canary_runs');
    source.database.exec(before);
    source.database.exec("ALTER TABLE canary_runs ADD COLUMN canary_id TEXT NOT NULL DEFAULT 'mail-todofy'");
    seed(source.database, 5);
    const bucket = new MemoryBucket();
    expect((await backupJob(source, bucket, SLOT)).at(-1)?.state?.status).toBe('ok');
    expect(
      json<Manifest>(bucket, `${PREFIX}${MANIFEST}`)
        .tables.find((table) => table.name === 'canary_runs')
        ?.columns.at(-1),
    ).toBe('canary_id');
    // A new store has the column too, so every backup of such a store restores into it.
    const target = homeStore();
    expect(await startRestore(target.storage, bucket.bucket, PREFIX, SLOT)).toEqual({ ok: true });
    await restoreAll(target, bucket);
    expect(restoreState(target.storage)).toMatchObject({ phase: 'done', error_code: '' });
    expect(restoreState(target.storage)?.verification?.every((item) => item.ok)).toBe(true);
    expect(dump(target.database).canary_runs).toEqual(dump(source.database).canary_runs);
  });

  it('gives a store made without canary_id (from 2026-10-05, the drill scratch among them) the column, and then restores', async () => {
    const { source, bucket } = await backedUp(5);
    const current = SCHEMA.find((statement) => statement.includes('CREATE TABLE IF NOT EXISTS canary_runs')) ?? '';
    const target = homeStore();
    target.database.exec('DROP TABLE canary_runs');
    target.database.exec(current.replace(/,\s*canary_id TEXT NOT NULL DEFAULT 'mail-todofy'/, ''));
    // Such a store refuses every backup of a store that has the column.
    expect(await startRestore(target.storage, bucket.bucket, PREFIX, SLOT)).toEqual({
      ok: false,
      code: 'backup_unsupported',
    });
    // Its next start adds it; a second start changes nothing.
    migrateCanaryId(target.storage);
    migrateCanaryId(target.storage);
    expect(await startRestore(target.storage, bucket.bucket, PREFIX, SLOT)).toEqual({ ok: true });
    await restoreAll(target, bucket);
    expect(restoreState(target.storage)).toMatchObject({ phase: 'done', error_code: '' });
    expect(dump(target.database).canary_runs).toEqual(dump(source.database).canary_runs);
  });

  it("ends the operation queue's unfinished runs lost: the lost store may have sent or ended them since", async () => {
    const source = homeStore();
    seed(source.database, 5);
    const insert = source.database
      .prepare(`INSERT INTO ops_runs (run_id, at, via, lease_id, kind, app, op, tier, undo, params, state, next_at, finished_at)
      VALUES (?, ?, 'ops', 'l-1', 'run', 'mail-hero', 'backup_now', 'T1', 'idempotent', '{}', ?, ?, ?)`);
    const at = Date.parse('2026-11-20T00:00:00Z');
    for (const [id, state] of [
      ['op-queued', 'queued'],
      ['op-sent', 'sent'],
      ['op-running', 'running'],
    ] as const)
      insert.run(id, at, state, at, null);
    insert.run('op-done', at, 'succeeded', null, at + 5000);
    const bucket = new MemoryBucket();
    expect((await backupJob(source, bucket, SLOT)).at(-1)?.state?.status).toBe('ok');
    const target = homeStore();
    expect(await startRestore(target.storage, bucket.bucket, PREFIX, SLOT)).toEqual({ ok: true });
    await restoreAll(target, bucket);
    expect(restoreState(target.storage)).toMatchObject({ phase: 'done' });
    expect(
      target.database.prepare('SELECT run_id, state, code, next_at, finished_at FROM ops_runs ORDER BY run_id').all(),
    ).toEqual([
      { run_id: 'op-done', state: 'succeeded', code: null, next_at: null, finished_at: at + 5000 },
      ...['op-queued', 'op-running', 'op-sent'].map((run_id) => ({
        run_id,
        state: 'lost',
        code: 'restored',
        next_at: null,
        finished_at: SLOT,
      })),
    ]);
  });

  it('repeats a failed step without duplicates, fails after three, refuses another backup, and resumes', async () => {
    const { source, bucket } = await backedUp(50);
    const expected = dump(source.database);
    const target = homeStore();
    expect(await startRestore(target.storage, bucket.bucket, PREFIX, SLOT)).toEqual({ ok: true });
    // A row in the way of the first table's seventh: the part's first six rows roll back with it.
    target.database
      .prepare(
        `INSERT INTO attention_occurrences (rowid, key, name, source, code, target, signature, etag, occurrence_seq)
      VALUES (7, 'blocking', 'attentionItems/blocking', 'newsletter', 'code', '{}', '[]', 'a1-blocking', 0)`,
      )
      .run();
    expect(await restoreStep(target.storage, bucket.bucket, SLOT)).toBe(SLOT + RESTORE_RETRY_MS);
    expect(restoreState(target.storage)).toMatchObject({
      phase: 'running',
      errors: 1,
      error_code: 'insert_failed',
      next: { table: 0, part: 0 },
    });
    expect(target.database.prepare('SELECT count(*) AS n FROM attention_occurrences').get()).toEqual({ n: 1 });
    target.database.exec("DELETE FROM attention_occurrences WHERE key = 'blocking'");
    // A part whose bytes changed, then a missing part: the third failure in a row fails the restore.
    const manifest = json<Manifest>(bucket, `${PREFIX}${MANIFEST}`);
    const first = manifest.tables.find((table) => table.name === 'attention_occurrences')?.parts[0]?.key ?? '';
    const original = bucket.objects.get(first);
    if (!original) throw new Error('missing part');
    bucket.objects.set(first, { ...original, data: new Uint8Array(gzipSync('[1,"corrupt"]\n')) });
    expect(await restoreStep(target.storage, bucket.bucket, SLOT)).toBe(SLOT + RESTORE_RETRY_MS);
    expect(restoreState(target.storage)).toMatchObject({ errors: 2, error_code: 'part_hash_mismatch' });
    bucket.objects.delete(first);
    expect(await restoreStep(target.storage, bucket.bucket, SLOT)).toBeNull();
    expect(restoreState(target.storage)).toMatchObject({
      phase: 'failed',
      errors: RESTORE_MAX_ERRORS,
      error_code: 'part_missing',
      finished_at: SLOT,
    });
    expect(restoreUnfinished(target.storage)).toBe(true);
    expect(await restoreStep(target.storage, bucket.bucket, SLOT)).toBeNull();
    // Another backup is refused; the same one (or none named) resumes where it stopped.
    expect(await startRestore(target.storage, bucket.bucket, 'backups/2020-01-01T000000Z/', SLOT)).toEqual({
      ok: false,
      code: 'restore_running',
    });
    bucket.objects.set(first, original);
    expect(await startRestore(target.storage, bucket.bucket, '', SLOT)).toEqual({ ok: true });
    expect(restoreState(target.storage)).toMatchObject({ phase: 'running', errors: 0, error_code: '' });
    await restoreAll(target, bucket);
    expect(restoreState(target.storage)?.phase).toBe('done');
    const restored = dump(target.database);
    expect(restored.attention_occurrences).toEqual(expected.attention_occurrences);
    expect(restored.canary_runs).toEqual(expected.canary_runs);
  });

  it('fails its verification when the rows differ from the manifest, and reports a part that does not read', async () => {
    const lines = '[1,"dashboard:tick_stale",1]\n';
    const part = new Uint8Array(gzipSync(lines));
    const key = `${PREFIX}tables/item_since/00001.ndjson.gz`;
    const manifest = (rows: number, partRows: number, sha256: string) =>
      JSON.stringify({
        format: BACKUP_FORMAT,
        schema_version: SCHEMA_VERSION,
        created_at: '2026-11-28T05:47:01Z',
        tables: [
          { name: 'item_since', columns: ['rowid', 'key', 'since'], rows, parts: [{ key, rows: partRows, sha256 }] },
        ],
      });
    const bucket = new MemoryBucket();
    await bucket.put(key, part);
    await bucket.put(`${PREFIX}${MANIFEST}`, manifest(2, 1, await sha256Hex(part)));
    const target = homeStore();
    expect(await startRestore(target.storage, bucket.bucket, PREFIX, SLOT)).toEqual({ ok: true });
    expect(await restoreStep(target.storage, bucket.bucket, SLOT)).toBeNull();
    expect(restoreState(target.storage)).toMatchObject({
      phase: 'failed',
      error_code: 'verification_failed',
      verification: [{ name: 'item_since', expected: 2, restored: 1, ok: false }],
    });

    const other = homeStore();
    await bucket.put(`${PREFIX}${MANIFEST}`, manifest(2, 2, await sha256Hex(part)));
    expect(await startRestore(other.storage, bucket.bucket, PREFIX, SLOT)).toEqual({ ok: true });
    expect(await restoreStep(other.storage, bucket.bucket, SLOT)).toBe(SLOT + RESTORE_RETRY_MS);
    expect(restoreState(other.storage)).toMatchObject({ errors: 1, error_code: 'part_rows_mismatch' });
    // Without the bucket the step fails like a missing backup, and repeats.
    expect(await restoreStep(other.storage, undefined, SLOT)).toBe(SLOT + RESTORE_RETRY_MS);
    expect(restoreState(other.storage)).toMatchObject({ errors: 2, error_code: 'backup_not_found' });
  });
});

/**
 * A HomeState on `store` with `bucket` bound, `copies` as BACKUP_COPIES when given and an Alarm in memory; no other
 * binding (an app call fails, no outbound).
 */
/** HomeState's namespace as its objects reach each other (the restore drill's scratch): ids by name, objects by id. */
class Objects {
  readonly homes = new Map<string, HomeState>();
  idFromName(name: string) {
    return { name, equals: (other: { name: string }) => other.name === name };
  }
  get(id: { name: string }): HomeState {
    const home = this.homes.get(id.name);
    if (home === undefined) throw new Error(`No object ${id.name}`);
    return home;
  }
}

/** A HomeState on `store` with its Alarm in memory; with `objects`, named `name` in that namespace. */
function homeOn(
  store: SqliteStore,
  bucket: MemoryBucket,
  copies?: BackupObjects,
  objects?: { namespace: Objects; name: string },
): { home: HomeState; alarm: { at: number | null } } {
  const alarm = { at: null as number | null };
  const storage = {
    ...store.storage,
    getAlarm: () => Promise.resolve(alarm.at),
    setAlarm: (at: number) => {
      alarm.at = at;
      return Promise.resolve();
    },
    deleteAlarm: () => {
      alarm.at = null;
      return Promise.resolve();
    },
  } as unknown as DurableObjectStorage;
  const ctx = {
    storage,
    blockConcurrencyWhile: <T>(fn: () => Promise<T>): Promise<T> => fn(),
    ...(objects ? { id: objects.namespace.idFromName(objects.name) } : {}),
  } as unknown as DurableObjectState;
  const env = {
    ACCOUNT_ID: '0'.repeat(32),
    CF_ANALYTICS_TOKEN: '',
    BUILD_SHA: 'unittest',
    HOME_BACKUPS: bucket.bucket,
    ...(copies ? { BACKUP_COPIES: copies } : {}),
    ...(objects ? { HOME: objects.namespace } : {}),
  } as unknown as Env;
  const home = new HomeState(ctx, env);
  if (objects) objects.namespace.homes.set(objects.name, home);
  return { home, alarm };
}

describe('HomeState while a restore is unfinished', () => {
  it("refuses every call but the backup's own, skips its ticks and keeps the restore's Alarm armed", async () => {
    const { bucket } = await backedUp(5);
    const target = homeStore();
    const { home, alarm } = homeOn(target, bucket);
    vi.useFakeTimers({ now: SLOT, toFake: ['Date'] });
    try {
      const started = await home.restoreBackup('');
      expect(started).toMatchObject({
        ok: true,
        status: { state: 'never', restore: { backup: PREFIX, state: 'running' } },
      });
      expect(alarm.at).toBe(SLOT);
      const request = '00000000-0000-4000-8000-000000000002';
      for (const call of [
        () => home.readHome(0, SLOT),
        () => home.readUsage(SLOT),
        () => home.view('home', false, null, SLOT),
        () => home.view('home', true, null, SLOT),
        () => home.view('cloudflare', true, null, SLOT),
        () => home.startCanary(SLOT),
        () => home.setGuardOverride('mail-hero', 'shed', SLOT),
        () => home.switchQuotaPlan('free', SLOT),
        () => home.releasesView(SLOT),
        () => home.requestWebsiteSync(request, SLOT),
        () => home.dismissAttention('attentionItems/k2', 'a1-2', request, SLOT),
        () => home.restoreAttention('attentionItems/k2', 'a1-2', request, SLOT),
        () => home.platformOpsKey(SLOT),
        () => home.rotatePlatformOpsKey(undefined, request, SLOT),
        () => home.passkeyStatus(SLOT),
        () => home.startPasskeyRegistration('', SLOT),
        () => home.startPasskeyAssertion({ kind: 'remove_passkey', passkey: 'passkeys/AAAA' }, SLOT),
        () => home.removePasskey('passkeys/AAAA', '', SLOT),
        () => home.finishPasskeyRegistration({} as never, SLOT),
        () => home.verifyPasskeyAssertion({} as never, SLOT),
        // OpsAgentApi, OpsReportApi and Home's pages of the inbox: a refused write would be audited into the tables.
        () => home.opsCall('agent', 'checkin', { action: 'start' }, SLOT),
        () => home.opsCall('owner', 'command', { request_id: request, command: { kind: 'owner_question' } }, SLOT),
        () => home.opsReport('synthetic-reserved', { reported_at: new Date(SLOT).toISOString() }, SLOT),
        () => home.opsInbox(SLOT),
        () => home.opsItems({ state: undefined, domain: undefined }, 10, ''),
        () => home.opsItem('items/M-1', SLOT),
        () => home.appRecord('apps/mail-hero', SLOT),
        () => home.decideOpsItem({ name: 'items/M-1', request_id: request } as never, SLOT),
        () => home.setOpsSwitch('agent_mode', 'off', undefined, request, SLOT),
        () => home.undoOpsChange('changes/op-00000000-0000-4000-8000-000000000001', undefined, request, SLOT),
        () => home.clearOpsIncident('incidents/agent_mode', undefined, request, SLOT),
        () => home.usageHistoryView('workers_requests', 7, SLOT),
        () => home.addUsageWindow({ hours: 2 } as never, request, SLOT),
        () => home.endUsageWindow('usageWindows/w1', request, SLOT),
      ])
        await expect(call()).rejects.toThrow(RESTORE_RUNNING);
      // A tick does nothing but arm a lost Alarm for the restore's next step.
      alarm.at = null;
      expect(await home.tick(SLOT)).toEqual({ ran: false });
      expect(alarm.at).toBe(SLOT + CONTINUE_MS);
      for (const table of ['state', 'ops_items', 'ops_audit', 'ops_runs', 'ops_requests', 'usage_windows'])
        expect(target.database.prepare(`SELECT count(*) AS n FROM ${table}`).get(), table).toEqual({ n: 0 });
      expect(home.backupStatus().restore?.state).toBe('running');
      expect(await home.restoreBackup(PREFIX)).toMatchObject({ ok: true });
      expect(await home.restoreBackup('backups/2020-01-01T000000Z/')).toEqual({ ok: false, code: 'restore_running' });
    } finally {
      vi.useRealTimers();
    }
  });

  it('refuses a refresh that waited its turn behind the RestoreBackup that started the restore, before it polls or writes', async () => {
    const { bucket } = await backedUp(5);
    const target = homeStore();
    const { home } = homeOn(target, bucket);
    const fetches = vi.fn(() => Promise.resolve(new Response('', { status: 503 })));
    vi.stubGlobal('fetch', fetches);
    vi.useFakeTimers({ now: SLOT, toFake: ['Date'] });
    try {
      // Asked before the restore has started, the refresh queues behind RestoreBackup: in its turn the restore runs.
      const started = home.restoreBackup('');
      const refresh = home.view('home', true, null, SLOT);
      expect(await started).toMatchObject({ ok: true });
      await expect(refresh).rejects.toThrow(RESTORE_RUNNING);
      expect(fetches).not.toHaveBeenCalled();
      expect(storeIsEmpty(target.storage.sql)).toBe(true);
      await restoreAll(target, bucket);
      expect(restoreState(target.storage)?.phase).toBe('done');
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('HomeState reading the production ledger', () => {
  it('writes nothing of a read a restore overtook, so the restore finds its store empty', async () => {
    const { bucket } = await backedUp(5);
    const target = homeStore();
    const { home } = homeOn(target, bucket);
    Object.assign((home as unknown as { env: Record<string, unknown> }).env, {
      GITHUB_ACTIONS_TOKEN: 'synthetic_token_0123456789',
      GITHUB_REPOSITORY: 'example-owner/example-repo',
    });
    let answer: (response: Response) => void = () => undefined;
    const asked = new Promise<Response>((resolve) => {
      answer = resolve;
    });
    vi.stubGlobal(
      'fetch',
      vi.fn(() => asked),
    );
    vi.useFakeTimers({ now: SLOT, toFake: ['Date'] });
    try {
      // 发布 waits on GitHub while the owner starts the restore; the answer comes back first.
      const read = home.releasesView(SLOT);
      expect(await home.restoreBackup('')).toMatchObject({ ok: true });
      answer(new Response('', { status: 503 }));
      await expect(read).rejects.toThrow(RESTORE_RUNNING);
      expect(storeIsEmpty(target.storage.sql)).toBe(true);
      await restoreAll(target, bucket);
      expect(restoreState(target.storage)?.phase).toBe('done');
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('HomeState ticks', () => {
  it('make no R2 call with the bucket bound, and arm a lost Alarm for the backup', async () => {
    const target = homeStore();
    const bucket = new MemoryBucket();
    const { home, alarm } = homeOn(target, bucket);
    vi.stubGlobal('fetch', () => Promise.resolve(new Response('', { status: 503 })));
    vi.useFakeTimers({ now: SLOT, toFake: ['Date'] });
    try {
      expect(await home.tick(SLOT)).toEqual({ ran: true });
      expect(storeIsEmpty(target.storage.sql)).toBe(false);
      expect(bucket.calls).toEqual({ put: 0, get: 0, head: 0, list: 0, delete: 0 });
      // No backup state yet: the first job is due at once, on the Alarm.
      expect(alarm.at).toBe(SLOT + CONTINUE_MS);
      // An armed Alarm stays as it is.
      alarm.at = SLOT + 5 * CONTINUE_MS;
      expect(await home.tick(SLOT + 30 * 60_000)).toEqual({ ran: true });
      expect(alarm.at).toBe(SLOT + 5 * CONTINUE_MS);
      expect(bucket.calls).toEqual({ put: 0, get: 0, head: 0, list: 0, delete: 0 });
    } finally {
      vi.useRealTimers();
    }
  });

  it("arm the second copy's next step when the Alarm is armed later, never sooner than it is due, and call nothing for it", async () => {
    const target = homeStore();
    const bucket = new MemoryBucket();
    const copies = new FakeBackupObjects();
    const { home, alarm } = homeOn(target, bucket, copies);
    vi.stubGlobal('fetch', () => Promise.resolve(new Response('', { status: 503 })));
    vi.useFakeTimers({ now: SLOT, toFake: ['Date'] });
    const copyState = () => target.storage.kv.get<CopyState>(SECOND_COPY_KEY);
    const backupState = () => target.storage.kv.get<BackupState>(BACKUP_KEY);
    /** Runs the copy's steps from `at` until no job runs, each when the last said, as the Alarm would. */
    const copyAll = async (at: number): Promise<void> => {
      for (let step = 0; step < 30; step++) {
        await runSecondCopy(target.storage, bucket.bucket, copies, at);
        const job = copyState()?.job;
        if (!job) return;
        at = job.next_at;
      }
      throw new Error('The copy did not end');
    };
    /** A tick at `at` with the Alarm armed at `armed`: where it leaves the Alarm, after no R2 or BackupObjects call. */
    const tickWith = async (at: number, armed: number): Promise<number | null> => {
      vi.setSystemTime(at);
      alarm.at = armed;
      const reads = { ...bucket.calls };
      const calls = copies.calls.length;
      expect(await home.tick(at)).toEqual({ ran: true });
      expect(bucket.calls).toEqual(reads);
      expect(copies.calls).toHaveLength(calls);
      return alarm.at;
    };
    // This month's restore drill passed (restore.ts): not due here.
    target.storage.kv.put(DRILL_KEY, {
      since: SLOT,
      running: null,
      last_passed_at: SLOT,
      last: { started_at: SLOT, finished_at: SLOT, backup: PREFIX, code: '', rows: 1 },
    } satisfies DrillRecord);
    try {
      // As the release that binds BACKUP_COPIES finds the object: rows (a tick wrote them), no copy state yet, and the
      // Alarm armed for the next daily slot. A tick arms it for the pull-back's check a second later, which lists the
      // namespace once and finds no copy; after it a tick leaves the slot's Alarm as it is.
      expect(await tickWith(SLOT - 30 * 60_000, SLOT)).toBe(SLOT - 30 * 60_000 + CONTINUE_MS);
      await runSecondCopy(target.storage, bucket.bucket, copies, SLOT - 30 * 60_000 + CONTINUE_MS);
      expect(target.storage.kv.get<PullState>(PULL_KEY)).toMatchObject({ phase: 'done', outcome: 'none' });
      expect(copies.calls.map((call) => call.method)).toEqual(['list']);
      expect(await tickWith(SLOT - 20 * 60_000, SLOT)).toBe(SLOT);
      // A complete backup: the next tick arms the Alarm for the copy's first step.
      const done = (await backupJob(target, bucket, SLOT)).at(-1)?.at ?? 0;
      expect(done).toBeGreaterThan(SLOT);
      const next = backupState()?.next_run ?? 0;
      expect(next).toBe(SLOT + 86_400_000);
      expect(await tickWith(done + 60_000, next)).toBe(done + 60_000 + CONTINUE_MS);
      expect(copyState()?.job ?? null).toBeNull();
      // Copied: a tick leaves the next slot's Alarm as it is.
      await copyAll(done + 60_000 + CONTINUE_MS);
      expect(copyState()?.copied?.prefix).toBe(PREFIX);
      expect(await tickWith(done + 30 * 60_000, next)).toBe(next);

      // The next day's copy ends failed: a tick arms the Alarm for its retry an hour later, not sooner, then leaves it.
      const nextDone = (await backupJob(target, bucket, next)).at(-1)?.at ?? 0;
      const prefix = backupState()?.last_key ?? '';
      await copies.preload(`${prefix}${MANIFEST}`, new Uint8Array(new TextEncoder().encode('{"other": "synthetic"}')));
      await copyAll(nextDone + CONTINUE_MS);
      const failedAt = copyState()?.failed?.at ?? 0;
      expect(copyState()).toMatchObject({ job: null, failed: { prefix, code: 'copy_conflict', jobs: 1 } });
      const following = backupState()?.next_run ?? 0;
      expect(following).toBeGreaterThan(failedAt + FAILED_RETRY_MS);
      expect(await tickWith(failedAt + 60_000, following)).toBe(failedAt + FAILED_RETRY_MS);
      expect(await tickWith(failedAt + 30 * 60_000, failedAt + FAILED_RETRY_MS)).toBe(failedAt + FAILED_RETRY_MS);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('the monthly restore drill', () => {
  it("restores the newest backup into its scratch object with Home's own restore, which empties itself, and keeps the outcome", async () => {
    const { source, bucket } = await backedUp(5);
    const namespace = new Objects();
    const main = homeOn(source, bucket, undefined, { namespace, name: HOME_OBJECT });
    const scratchStore = homeStore();
    const scratch = homeOn(scratchStore, bucket, undefined, { namespace, name: DRILL_OBJECT });
    vi.stubGlobal('fetch', () => Promise.resolve(new Response('', { status: 503 })));
    vi.useFakeTimers({ now: SLOT + 3_600_000, toFake: ['Date'] });
    /** Fires `of`'s Alarm while it is armed (at most `limit` times) or until `done`, each at its armed time. */
    const alarms = async (of: { home: HomeState; alarm: { at: number | null } }, done: () => boolean, limit = 40) => {
      for (let run = 0; run < limit && of.alarm.at !== null && !done(); run++) {
        vi.setSystemTime(Math.max(of.alarm.at, Date.now()));
        of.alarm.at = null;
        await of.home.alarm();
      }
    };
    try {
      // Only the scratch answers the drill's calls.
      await expect(main.home.drillStart()).rejects.toThrow('not_drill_scratch');
      await expect(main.home.drillState()).rejects.toThrow('not_drill_scratch');
      expect(drillRecord(source.storage.kv)).toBeNull();

      // The main object's Alarm (after the backup's verification) starts a drill in the scratch.
      main.alarm.at = Date.now();
      await alarms(main, () => drillRecord(source.storage.kv) !== null);
      const started = drillRecord(source.storage.kv);
      expect(started).toMatchObject({ last: null, running: { started_at: Date.now() } });
      expect(main.alarm.at).toBe((started?.running?.checked_at ?? 0) + DRILL_POLL_MS);
      expect(restoreState(scratchStore.storage)).toMatchObject({ drill: true, phase: 'running', backup: PREFIX });

      // The scratch's Alarm runs the restore's steps, then empties the object but for the drill's state.
      await alarms(scratch, () => false);
      expect(scratch.alarm.at).toBeNull();
      const state = restoreState(scratchStore.storage);
      expect(state).toMatchObject({ drill: true, phase: 'done', error_code: '' });
      expect(state?.verification?.length).toBeGreaterThan(0);
      expect(state?.verification?.every((check) => check.ok)).toBe(true);
      expect(storeIsEmpty(scratchStore.storage.sql)).toBe(true);
      expect([...scratchStore.storage.kv.list()].map(([key]) => key)).toEqual(['restore']);
      // It refuses every other call: it is no Home.
      await expect(scratch.home.readHome(0, Date.now())).rejects.toThrow(RESTORE_RUNNING);

      // The main object reads it back at its next poll and keeps a passed drill: no condition.
      await alarms(main, () => drillRecord(source.storage.kv)?.running === null);
      const record = drillRecord(source.storage.kv);
      expect(record).toMatchObject({ running: null, last: { backup: PREFIX, code: '' } });
      expect(record?.last?.rows).toBe(state?.verification?.reduce((sum, check) => sum + check.restored, 0));
      expect(record?.last_passed_at).toBe(record?.last?.finished_at);
      expect(drillConditions(record ?? null, Date.now())).toEqual([]);
      // The next one is a month on.
      expect(main.alarm.at).toBeLessThan((record?.last?.finished_at ?? 0) + 30 * 86_400_000 + 1);
    } finally {
      vi.useRealTimers();
      vi.unstubAllGlobals();
    }
  });
});

describe('GetBackupStatus', () => {
  /** The status without a second copy's binding (test/second-copy.test.ts and backup-overview.test.ts have one). */
  const statusOf = (storage: SqliteStore['storage'], bucket: R2Bucket | undefined) =>
    backupStatusView(storage, bucket, secondCopyFacts(storage, bucket, undefined), SLOT);
  const NO_COPY = { state: 'not_configured' };
  /** A time as the wire profile writes it. */
  const wire = (ms: number): string => new Date(ms).toISOString().replace('.000Z', 'Z');

  it('answers the job and the last restore as common.backup.v1 says, and no job without the bucket', async () => {
    const store = homeStore();
    expect(expectWire(BackupStatusSchema, statusOf(store.storage, undefined))).toEqual({
      name: 'backupStatus',
      state: 'unconfigured',
      second_copy: NO_COPY,
    });
    const bucket = new MemoryBucket();
    expect(statusOf(store.storage, bucket.bucket)).toEqual({
      name: 'backupStatus',
      state: 'never',
      second_copy: NO_COPY,
    });

    const backed = await backedUp(5);
    expect(expectWire(BackupStatusSchema, statusOf(backed.source.storage, backed.bucket.bucket))).toEqual({
      name: 'backupStatus',
      state: 'succeeded',
      last_backup_time: wire(SLOT + 1000),
      last_backup: PREFIX,
      second_copy: NO_COPY,
    });
    // The backup overview's entry: the same without the restore.
    const target = homeStore();
    await startRestore(target.storage, backed.bucket.bucket, '', SLOT);
    expect(backupStatusView(target.storage, backed.bucket.bucket, null, SLOT, { restore: false })).toEqual({
      name: 'backupStatus',
      state: 'never',
    });
    const running = expectWire(BackupStatusSchema, statusOf(target.storage, backed.bucket.bucket));
    expect(running.restore).toEqual({
      backup: PREFIX,
      state: 'running',
      start_time: wire(SLOT),
      backup_time: '2026-11-28T05:47:01Z',
      part_count: 8,
    });
    await restoreAll(target, backed.bucket);
    const done = expectWire(BackupStatusSchema, statusOf(target.storage, backed.bucket.bucket));
    expect(done).toMatchObject({
      state: 'never',
      restore: { state: 'succeeded', loaded_part_count: 8, part_count: 8, end_time: wire(SLOT) },
    });
    expect(
      done.restore?.tables?.map((table) => [table.table, table.expected_row_count === table.restored_row_count]),
    ).toEqual([
      ['attention_occurrences', true],
      ['canary_runs', true],
      ['guard_applied', true],
      ['item_since', true],
      ['ops_audit', true],
      ['ops_fix_locks', true],
      ['ops_items', true],
      ['ops_requests', true],
      ['ops_rounds', true],
      ['ops_runs', true],
      ['state', true],
      ['status_days', true],
      ['usage_days', true],
      ['usage_windows', true],
      ['website_sync_requests', true],
    ]);
  });
});
