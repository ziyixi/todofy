import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, onTestFinished } from 'vitest';
import { URL } from 'node:url';
import { gunzipSync, gzipSync } from 'node:zlib';
import {
  backupStep,
  bodyKey,
  drillDue,
  drillReport,
  drillTurn,
  manualPrefix,
  newBackup,
  newDrillState,
  pageKey,
  planDailyPrune,
  pruneManualStep,
  pruneStep,
  scratchTableSql,
  BODIES_PER_STEP,
  DAILY_KEEP,
  DRILL_ATTEMPTS,
  DRILL_PASS_INTERVAL_MS,
  DRILL_RETRY_DELAY_MS,
  DRILL_RETRY_INTERVAL_MS,
  DRILL_STALE_MS,
  DRILL_TABLE,
  MANUAL_PREFIX,
  PRUNE_KEYS_PER_STEP,
  type BackupEnv,
  type BackupComplete,
  type DrillOutcome,
  type DrillState,
  type RequestRow,
} from '../src/backup.ts';
import { Store, monthlyCostSql } from '../src/store.ts';
import { backupPrefix, readMetadata, restoreSql, verifyFiles } from '../../tools/backup-restore.ts';

const SCHEMA = readFileSync(new URL('../../migrations/0001_router.sql', import.meta.url), 'utf8');
const OPENAI_INDEX = readFileSync(new URL('../../migrations/0005_openai_started_index.sql', import.meta.url), 'utf8');
const CLAUDE_INDEX = readFileSync(new URL('../../migrations/0006_claude_started_index.sql', import.meta.url), 'utf8');
const GEMINI_INDEX = readFileSync(new URL('../../migrations/0008_gemini_started_index.sql', import.meta.url), 'utf8');
const NOW = Date.parse('2026-10-28T04:47:00Z');
const DAY = 86_400_000;

/** The value a test expects to be there; a missing one fails the test here. */
function present<T>(value: T | null | undefined): T {
  assert.ok(value !== null && value !== undefined, 'expected a value');
  return value;
}

class Database {
  readonly sql = new DatabaseSync(':memory:');
  readonly queries: string[] = [];
  constructor() {
    this.sql.exec(SCHEMA);
  }
  prepare(query: string) {
    const sql = this.sql;
    const queries = this.queries;
    let values: (string | number | null)[] = [];
    return {
      bind(...bindings: (string | number | null)[]) {
        values = bindings;
        return this;
      },
      first(column?: string) {
        queries.push(query);
        const result = sql.prepare(query).get(...values) as Record<string, unknown> | undefined;
        return Promise.resolve(result ? (column ? (result[column] ?? null) : result) : null);
      },
      all() {
        queries.push(query);
        return Promise.resolve({ results: sql.prepare(query).all(...values) });
      },
    };
  }
  insert(row: RequestRow) {
    const columns = Object.keys(row);
    this.sql
      .prepare(`INSERT INTO requests (${columns.join(',')}) VALUES (${columns.map(() => '?').join(',')})`)
      .run(...columns.map((column) => row[column] ?? null));
  }
}

interface Stored {
  bytes: Uint8Array;
  httpMetadata: Record<string, string>;
  customMetadata: Record<string, string>;
}
class Bucket {
  readonly objects = new Map<string, Stored>();
  gets: string[] = [];
  puts: string[] = [];
  failPut = '';
  seed(key: string, value: string, httpMetadata = { contentType: 'application/json' }) {
    this.objects.set(key, { bytes: new TextEncoder().encode(value), httpMetadata, customMetadata: {} });
  }
  lists = 0;
  deletes: string[][] = [];
  failList = false;
  /** R2's list: keys in order, at most `limit` (1,000 by default); with a delimiter, the common prefixes after `prefix`. */
  list({ prefix = '', delimiter, limit = 1000 }: { prefix?: string; delimiter?: string; limit?: number } = {}) {
    this.lists += 1;
    if (this.failList) return Promise.reject(new Error('synthetic_list_failure'));
    const keys = [...this.objects.keys()].filter((key) => key.startsWith(prefix)).sort();
    if (!delimiter)
      return Promise.resolve({
        objects: keys.slice(0, limit).map((key) => ({ key })),
        delimitedPrefixes: [] as string[],
        truncated: keys.length > limit,
      });
    const prefixes = [
      ...new Set(
        keys
          .map((key) => key.slice(prefix.length))
          .filter((rest) => rest.includes(delimiter))
          .map((rest) => prefix + rest.slice(0, rest.indexOf(delimiter) + delimiter.length)),
      ),
    ];
    return Promise.resolve({
      objects: [],
      delimitedPrefixes: prefixes.slice(0, limit),
      truncated: prefixes.length > limit,
    });
  }
  heads: string[] = [];
  head(key: string) {
    this.heads.push(key);
    const object = this.objects.get(key);
    return Promise.resolve(object ? { key, size: object.bytes.length } : null);
  }
  delete(keys: string[]) {
    this.deletes.push(keys);
    for (const key of keys) this.objects.delete(key);
    return Promise.resolve();
  }
  get(key: string) {
    this.gets.push(key);
    const object = this.objects.get(key);
    if (!object) return Promise.resolve(null);
    return Promise.resolve({
      body: new Response(object.bytes).body,
      size: object.bytes.length,
      httpMetadata: object.httpMetadata,
      customMetadata: object.customMetadata,
      json() {
        return Promise.resolve(JSON.parse(new TextDecoder().decode(object.bytes)) as unknown);
      },
    });
  }
  async put(
    key: string,
    value: BodyInit,
    options: { httpMetadata?: Record<string, string>; customMetadata?: Record<string, string> } = {},
  ) {
    this.puts.push(key);
    if (key === this.failPut) throw new Error('synthetic_storage_failure');
    const bytes = new Uint8Array(await new Response(value).arrayBuffer());
    this.objects.set(key, {
      bytes,
      httpMetadata: options.httpMetadata ?? {},
      customMetadata: options.customMetadata ?? {},
    });
    return { key, size: bytes.length };
  }
}

function environment() {
  const db = new Database();
  const source = new Bucket();
  const backups = new Bucket();
  return { db, source, backups, env: { DB: db, REQUEST_BODIES: source, BACKUPS: backups } as unknown as BackupEnv };
}

function row(index: number, changes: Partial<RequestRow> = {}): RequestRow {
  const id = `synthetic-${index}`;
  return {
    id,
    app: 'newsletter',
    model: 'models/sol-6-1',
    state: 'succeeded',
    started_ms: NOW - 1000,
    completed_ms: NOW - 500,
    body_key: `requests/newsletter/${id}.json`,
    content_expire_ms: NOW + DAY,
    input_hash: `synthetic-hash-${index}`,
    generation_json: JSON.stringify({
      output: '',
      usage: { input_tokens: index, available: true },
      historical_value: "汉字 'quoted'\nkept",
    }),
    ...changes,
  };
}

async function finish(env: BackupEnv, initial = newBackup(NOW)) {
  let cursor = initial;
  for (let step = 0; step < 200; step += 1) {
    const before = structuredClone(cursor);
    const result = await backupStep(env, cursor, NOW + step);
    assert.deepEqual(cursor, before, 'the owner persists only a successfully returned cursor');
    if (result.finished) return result;
    assert.ok(result.next);
    cursor = result.next;
  }
  throw new Error('synthetic_backup_did_not_finish');
}

function marker(bucket: Bucket, prefix = newBackup(NOW).prefix): BackupComplete {
  return JSON.parse(
    new TextDecoder().decode(present(bucket.objects.get(`${prefix}complete.json`)).bytes),
  ) as BackupComplete;
}

function localCopy(bucket: Bucket, prefix: string) {
  const temporaryRoot = new URL('../.tmp/', import.meta.url);
  mkdirSync(temporaryRoot, { recursive: true });
  const directory = mkdtempSync(join(temporaryRoot.pathname, 'backup-'));
  for (const [key, value] of bucket.objects) {
    if (!key.startsWith(prefix)) continue;
    const path = join(directory, key.slice(prefix.length));
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, value.bytes);
  }
  return directory;
}

test('pages all completed log columns, fixes the initial row range, and copies at most ten bodies per tick', async () => {
  const { db, source, backups, env } = environment();
  onTestFinished(() => {
    db.sql.close();
  });
  for (let index = 0; index < 205; index += 1) {
    const saved = row(index, { content_expire_ms: index < 25 ? NOW + DAY : NOW - DAY });
    db.insert(saved);
    if (index < 25)
      source.seed(saved.body_key, JSON.stringify({ input: `Synthetic input ${index}`, output: '合成输出' }));
  }
  db.insert(row(999, { state: 'running', completed_ms: null }));
  let cursor = present((await backupStep(env, newBackup(NOW), NOW)).next);
  db.insert(row(1000)); // Started after the snapshot's max rowid was fixed.
  let done = false;
  for (let step = 0; step < 30; step += 1) {
    const gets = source.gets.length;
    const puts = backups.puts.length;
    const result = await backupStep(env, cursor, NOW + step);
    assert.ok(source.gets.length - gets <= BODIES_PER_STEP);
    assert.ok(backups.puts.length - puts <= BODIES_PER_STEP);
    if (result.finished) {
      done = true;
      break;
    }
    cursor = present(result.next);
  }
  assert.ok(done);
  assert.deepEqual(marker(backups), {
    requests: 205,
    bodies: 25,
    body_bytes: [...source.objects.values()].reduce((sum, object) => sum + object.bytes.length, 0),
    started_ms: NOW,
    completed_ms: marker(backups).completed_ms,
    page_count: 3,
  });
  const restored = [0, 1, 2].flatMap((page) =>
    new TextDecoder()
      .decode(gunzipSync(present(backups.objects.get(pageKey(cursor.prefix, page))).bytes))
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as RequestRow),
  );
  assert.equal(restored.length, 205);
  assert.deepEqual(restored[0], row(0));
  assert.equal(
    restored.some((saved) => saved.id === 'synthetic-999' || saved.id === 'synthetic-1000'),
    false,
  );
  assert.ok(db.queries.every((query) => !query.includes('OFFSET')));
});

test('skips expired/unavailable bodies and never exports conversations or environment secrets', async () => {
  const { db, source, backups, env } = environment();
  onTestFinished(() => {
    db.sql.close();
  });
  const kept = row(1);
  db.insert(kept);
  db.insert(row(2, { content_expire_ms: NOW }));
  db.insert(row(3, { generation_json: '{"content_unavailable":true}' }));
  db.insert(row(4, { state: 'running', completed_ms: null }));
  // Wire JSON omits a false OUTPUT_ONLY boolean in the current owner projection.
  db.insert(row(5, { generation_json: '{"generation":{"name":"requests/synthetic-5"}}' }));
  source.seed(kept.body_key, '{"input":"Synthetic prompt","output":"Synthetic answer"}');
  source.seed('conversations/synthetic/config.json', '{"private":"excluded"}');
  const extras = { ...env, ANTHROPIC_API_KEY: 'synthetic-secret-must-stay-out' };
  await finish(extras);
  assert.equal(marker(backups).requests, 4);
  assert.equal(marker(backups).bodies, 1);
  assert.deepEqual(source.gets, [kept.body_key]);
  assert.equal(
    [...backups.objects.keys()].some((key) => key.includes('conversations')),
    false,
  );
  const metadata = new TextDecoder().decode(
    gunzipSync(present(backups.objects.get(pageKey(newBackup(NOW).prefix, 0))).bytes),
  );
  assert.equal(metadata.includes('synthetic-secret'), false);
  assert.equal(metadata.includes('_backup_rowid'), false);
  assert.deepEqual(
    present(backups.objects.get(bodyKey(newBackup(NOW).prefix, kept.body_key))).bytes,
    present(source.objects.get(kept.body_key)).bytes,
  );
});

test('a failed body batch leaves no completion marker and repeats safely from the unchanged cursor', async () => {
  const { db, source, backups, env } = environment();
  onTestFinished(() => {
    db.sql.close();
  });
  for (let index = 0; index < 12; index += 1) {
    const saved = row(index);
    db.insert(saved);
    source.seed(saved.body_key, JSON.stringify({ output: index }));
  }
  const planned = present((await backupStep(env, newBackup(NOW))).next);
  const cursor = present((await backupStep(env, planned)).next);
  const before = structuredClone(cursor);
  backups.failPut = bodyKey(cursor.prefix, row(5).body_key);
  await assert.rejects(backupStep(env, cursor), /synthetic_storage_failure/);
  assert.deepEqual(cursor, before);
  assert.equal(backups.objects.has(`${cursor.prefix}complete.json`), false);
  backups.failPut = '';
  await finish(env, cursor);
  assert.equal(marker(backups).bodies, 12);
  assert.equal([...backups.objects.keys()].filter((key) => key.includes('/bodies/')).length, 12);
});

test('a missing retained body fails the copy instead of publishing a complete backup', async () => {
  const { db, backups, env } = environment();
  onTestFinished(() => {
    db.sql.close();
  });
  db.insert(row(1));
  await assert.rejects(finish(env), /backup_retained_body_missing/);
  assert.equal(backups.objects.has(`${newBackup(NOW).prefix}complete.json`), false);
});

test('an empty backup completes and a completed UTC day is never overwritten', async () => {
  const { db, backups, env } = environment();
  onTestFinished(() => {
    db.sql.close();
  });
  const result = await finish(env);
  assert.deepEqual(result.counts, { requests: 0, bodies: 0, body_bytes: 0 });
  const saved = structuredClone([...backups.objects]);
  const queryCount = db.queries.length;
  db.insert(row(1));
  assert.equal((await backupStep(env, newBackup(NOW + 1000))).finished, true);
  assert.equal(db.queries.length, queryCount);
  assert.deepEqual([...backups.objects], saved);
});

test('restores gzip pages and exact body files into empty resources without changing expiry or log values', async () => {
  const { db, source, backups, env } = environment();
  const target = new Database();
  const targetBodies = new Bucket();
  onTestFinished(() => {
    db.sql.close();
    target.sql.close();
  });
  for (let index = 0; index < 103; index += 1) {
    const saved = row(index, {
      state: index === 0 ? 'failed' : 'succeeded',
      content_expire_ms: index < 3 ? NOW + DAY : NOW - DAY,
    });
    db.insert(saved);
    if (index < 3)
      source.seed(saved.body_key, JSON.stringify({ input: "Synthetic 'quoted' 汉字\ninput", output: String(index) }));
  }
  await finish(env);
  const directory = localCopy(backups, newBackup(NOW).prefix);
  onTestFinished(() => {
    rmSync(directory, { recursive: true, force: true });
  });
  const backup = readMetadata(directory);
  verifyFiles(backup, directory);
  target.sql.exec(restoreSql(backup));
  for (const key of backup.bodyKeys) await targetBodies.put(key, readFileSync(join(directory, 'bodies', key)));
  assert.equal(present(target.sql.prepare('SELECT count(*) AS n FROM requests').get()).n, 103);
  assert.equal(targetBodies.objects.size, 3);
  assert.deepEqual(
    target.sql.prepare('SELECT * FROM requests ORDER BY rowid').all(),
    db.sql.prepare('SELECT * FROM requests ORDER BY rowid').all(),
  );
  for (const [key, original] of source.objects)
    assert.deepEqual(present(targetBodies.objects.get(key)).bytes, original.bytes);
  assert.equal(
    present(target.sql.prepare('SELECT content_expire_ms FROM requests WHERE id = ?').get('synthetic-0'))
      .content_expire_ms,
    NOW + DAY,
  );
});

test('restore refuses missing pages and mismatched completion counts or body bytes', async () => {
  const { db, source, backups, env } = environment();
  onTestFinished(() => {
    db.sql.close();
  });
  const saved = row(1);
  db.insert(saved);
  source.seed(saved.body_key, '{"output":"Synthetic"}');
  await finish(env);
  const directory = localCopy(backups, newBackup(NOW).prefix);
  onTestFinished(() => {
    rmSync(directory, { recursive: true, force: true });
  });
  const complete = marker(backups);
  writeFileSync(join(directory, 'complete.json'), JSON.stringify({ ...complete, requests: 2 }));
  assert.throws(() => readMetadata(directory), /backup_request_count_mismatch/);
  writeFileSync(join(directory, 'complete.json'), JSON.stringify({ ...complete, bodies: 0 }));
  assert.throws(() => readMetadata(directory), /backup_body_count_mismatch/);
  writeFileSync(join(directory, 'complete.json'), JSON.stringify(complete));
  const backup = readMetadata(directory);
  writeFileSync(join(directory, 'bodies', saved.body_key), 'truncated');
  assert.throws(() => {
    verifyFiles(backup, directory);
  }, /backup_body_bytes_mismatch/);
  rmSync(join(directory, pageKey('', 0)));
  assert.throws(() => readMetadata(directory));
});

test('a manual copy takes the same steps under manual/<start>/, never a daily prefix, and restores the same way', async () => {
  const { db, source, backups, env } = environment();
  onTestFinished(() => {
    db.sql.close();
  });
  const saved = row(1);
  db.insert(saved);
  source.seed(saved.body_key, '{"input":"Synthetic manual input"}');
  // A daily copy of the same day is complete already: the manual one still copies, beside it.
  await finish(env);
  const daily = structuredClone([...backups.objects]);
  const started = NOW + 3 * 3_600_000 + 3 * 60_000 + 25_123;
  const manual = newBackup(started, 'manual');
  assert.equal(manual.prefix, 'manual/2026-10-28T075025Z/');
  assert.equal(manualPrefix(started), manual.prefix);
  assert.match(manual.prefix, MANUAL_PREFIX);
  for (const wrong of [
    'manual/2026-10-28T07:50:25Z/',
    'manual/2026-10-28/',
    'daily/2026-10-28/',
    'manual/2026-10-28T075025Z',
  ])
    assert.doesNotMatch(wrong, MANUAL_PREFIX);
  const result = await finish(env, manual);
  assert.deepEqual(result.counts, {
    requests: 1,
    bodies: 1,
    body_bytes: present(source.objects.get(saved.body_key)).bytes.length,
  });
  assert.deepEqual(marker(backups, manual.prefix), {
    ...result.counts,
    started_ms: started,
    completed_ms: marker(backups, manual.prefix).completed_ms,
    page_count: 1,
  });
  for (const [key, value] of daily) assert.deepEqual(backups.objects.get(key), value, `${key} is unchanged`);
  const directory = localCopy(backups, manual.prefix);
  onTestFinished(() => {
    rmSync(directory, { recursive: true, force: true });
  });
  const backup = readMetadata(directory);
  verifyFiles(backup, directory);
  assert.deepEqual(backup.bodyKeys, [saved.body_key]);
});

test('the cleanup deletes every manual copy but the kept ones, a bounded batch per step, and never a daily one', async () => {
  const backups = new Bucket();
  const kept = 'manual/2026-10-28T075025Z/';
  const open = 'manual/2026-10-29T080000Z/';
  backups.seed(`${kept}complete.json`, '{}');
  backups.seed(`${open}requests/00000.ndjson.gz`, '');
  backups.seed('daily/2026-10-27/complete.json', '{}');
  backups.seed('manual/2026-10-20T010203Z/complete.json', '{}');
  for (let index = 0; index < PRUNE_KEYS_PER_STEP + 5; index += 1)
    backups.seed(
      `manual/2026-10-21T010203Z/bodies/requests/todofy/synthetic-${String(index).padStart(5, '0')}.json`,
      '{}',
    );
  const bucket = backups as unknown as R2Bucket;
  let steps = 0;
  while (await pruneManualStep(bucket, [kept, open])) {
    steps += 1;
    assert.ok(steps < 10);
  }
  // 1,005 + 1 objects in two copies: three deleting steps of at most 1,000 keys, then one that finds none.
  assert.deepEqual(
    backups.deletes.map((keys) => keys.length),
    [1, PRUNE_KEYS_PER_STEP, 5],
  );
  assert.equal(steps, 3);
  assert.deepEqual([...backups.objects.keys()].sort(), [
    'daily/2026-10-27/complete.json',
    `${kept}complete.json`,
    `${open}requests/00000.ndjson.gz`,
  ]);
  // Nothing to keep: every manual copy goes, the daily ones stay.
  while (await pruneManualStep(bucket, []));
  assert.deepEqual([...backups.objects.keys()], ['daily/2026-10-27/complete.json']);
  const lists = backups.lists;
  assert.equal(await pruneManualStep(bucket, []), false);
  assert.equal(backups.lists - lists, 1, 'one list when there is nothing to delete');
  backups.failList = true;
  await assert.rejects(pruneManualStep(bucket, []), /synthetic_list_failure/);
});

test('the daily prune keeps the newest seven complete daily copies and the one being written, whatever their age', async () => {
  const backups = new Bucket();
  const bucket = backups as unknown as R2Bucket;
  const day = (offset: number) => new Date(NOW - offset * DAY).toISOString().slice(0, 10);
  // Ten complete daily copies a day apart, two of them a year old (the job stopped once); one failed job's parts between
  // them, and one older than all; the copy a daily job is writing now.
  const complete = [0, 1, 2, 4, 5, 6, 7, 8, 370, 371].map((offset) => `daily/${day(offset)}/`);
  for (const prefix of complete) {
    backups.seed(`${prefix}complete.json`, '{}');
    backups.seed(`${prefix}requests/00000.ndjson.gz`, '');
  }
  backups.seed(`daily/${day(3)}/requests/00000.ndjson.gz`, '');
  backups.seed(`daily/${day(400)}/bodies/requests/todofy/synthetic-1.json`, '{}');
  const current = `daily/${new Date(NOW + DAY).toISOString().slice(0, 10)}/`;
  backups.seed(`${current}requests/00000.ndjson.gz`, '');
  // Manual copies: one started the day before the oldest daily copy kept, one on that day, one today.
  for (const prefix of [`manual/${day(8)}T235959Z/`, `manual/${day(7)}T000000Z/`, `manual/${day(0)}T120000Z/`])
    backups.seed(`${prefix}complete.json`, '{}');
  backups.seed('daily/notes.txt', '');
  const doomed = await planDailyPrune(bucket, current);
  assert.deepEqual(doomed, [
    `daily/${day(400)}/`,
    `daily/${day(371)}/`,
    `daily/${day(370)}/`,
    `daily/${day(8)}/`,
    `daily/${day(3)}/`,
    `manual/${day(8)}T235959Z/`,
  ]);
  assert.equal(backups.lists, 2, 'one listing of the daily copies and one of the manual ones');
  assert.ok(backups.heads.length <= DAILY_KEEP + 1, 'it stops reading markers once seven complete copies are found');
  let left = doomed;
  for (let step = 0; left.length; step += 1) {
    assert.ok(step < 20);
    left = await pruneStep(bucket, left);
  }
  const prefixes = new Set(
    [...backups.objects.keys()].map((key) => key.slice(0, key.indexOf('/', key.indexOf('/') + 1) + 1)),
  );
  assert.deepEqual(
    [...prefixes].filter((prefix) => prefix.startsWith('daily/')).sort(),
    [...[0, 1, 2, 4, 5, 6, 7].map((offset) => `daily/${day(offset)}/`), current].sort(),
  );
  assert.deepEqual([...prefixes].filter((prefix) => prefix.startsWith('manual/')).sort(), [
    `manual/${day(7)}T000000Z/`,
    `manual/${day(0)}T120000Z/`,
  ]);
  assert.ok(backups.objects.has('daily/notes.txt'), 'nothing but copy prefixes is touched');
  // Fewer than seven complete copies: every one stays, and so does every manual copy.
  const young = new Bucket();
  for (const offset of [0, 1, 30]) young.seed(`daily/${day(offset)}/complete.json`, '{}');
  young.seed(`manual/${day(90)}T000000Z/complete.json`, '{}');
  assert.deepEqual(await planDailyPrune(young as unknown as R2Bucket, null), []);
});

test('a daily prune step deletes a bounded batch of one copy and keeps it listed until it is empty', async () => {
  const backups = new Bucket();
  const bucket = backups as unknown as R2Bucket;
  for (let index = 0; index < PRUNE_KEYS_PER_STEP + 3; index += 1)
    backups.seed(`daily/2026-01-02/bodies/requests/todofy/synthetic-${String(index).padStart(5, '0')}.json`, '{}');
  backups.seed('daily/2026-01-03/complete.json', '{}');
  let left = await pruneStep(bucket, ['daily/2026-01-02/', 'daily/2026-01-03/']);
  assert.deepEqual(left, ['daily/2026-01-02/', 'daily/2026-01-03/']);
  left = await pruneStep(bucket, left);
  assert.deepEqual(left, ['daily/2026-01-03/']);
  assert.deepEqual(
    backups.deletes.map((keys) => keys.length),
    [PRUNE_KEYS_PER_STEP, 3],
  );
  assert.deepEqual(
    await pruneStep(bucket, ['daily/../', 'models/x/']),
    ['models/x/'],
    'a name that is not a copy is dropped',
  );
  assert.deepEqual(await pruneStep(bucket, left), []);
  assert.deepEqual([...backups.objects.keys()], []);
  backups.failList = true;
  await assert.rejects(pruneStep(bucket, ['daily/2026-01-04/']), /synthetic_list_failure/);
});

test('the restore tool downloads a daily copy by date or the manual one by its prefix, never both', () => {
  assert.equal(backupPrefix(['download', '--date', '2026-10-28', '--out', '/private/x']), 'daily/2026-10-28/');
  assert.equal(
    backupPrefix(['download', '--backup', 'manual/2026-10-28T075025Z', '--out', '/private/x']),
    'manual/2026-10-28T075025Z/',
  );
  for (const [args, code] of [
    [['download', '--out', '/private/x'], /usage_date_or_backup/],
    [['download', '--date', '2026-10-28', '--backup', 'manual/2026-10-28T075025Z'], /usage_date_or_backup/],
    [['download', '--date', '2026-02-30'], /invalid_backup_date/],
    [['download', '--backup', 'daily/2026-10-28'], /invalid_backup_prefix/],
    [['download', '--backup', 'manual/2026-10-28T075025Z/'], /invalid_backup_prefix/],
    [['download', '--backup', 'manual/../daily/2026-10-28'], /invalid_backup_prefix/],
    [['download', '--backup', '--out'], /required_option_backup/],
  ] as const)
    assert.throws(() => backupPrefix([...args]), code, args.join(' '));
});

test("monthlyCost uses each provider's partial index and preserves exact monthly spend totals", async () => {
  const baseline = new Database();
  const indexed = new Database();
  indexed.sql.exec(OPENAI_INDEX);
  indexed.sql.exec(CLAUDE_INDEX);
  indexed.sql.exec(GEMINI_INDEX);
  onTestFinished(() => {
    baseline.sql.close();
    indexed.sql.close();
  });

  const monthNow = Date.UTC(2026, 10, 24, 12, 0, 0);
  const inMonth = Date.UTC(2026, 10, 15, 0, 0, 0);
  const priorMonth = Date.UTC(2026, 9, 31, 23, 59, 0);
  const seed = (id: string, model: string, started_ms: number, cost: number) => {
    for (const database of [baseline, indexed])
      database.insert(
        row(0, {
          id,
          model,
          started_ms,
          completed_ms: started_ms,
          generation_json: JSON.stringify({ generation: { usage: { estimated_cost_microusd: cost } } }),
        }),
      );
  };

  for (let i = 0; i < 40; i += 1) seed(`anth-${i}`, 'claude-haiku-5-5', inMonth + i, 50_000);
  seed('anth-prev', 'claude-sonnet-5-5', priorMonth, 777);
  seed('gem-1', 'gemini-3.5-flash', inMonth + 50, 888);
  seed('oai-prev', 'openai/gpt-6.1-sol', priorMonth, 999);
  seed('oai-1', 'openai/gpt-6.1-sol', inMonth + 100, 1200);
  seed('oai-2', 'openai/gpt-6-astra', inMonth + 200, 3400);

  for (const [provider, expected] of [
    ['openai', 4600],
    ['anthropic', 2_000_000],
    ['gemini', 888],
  ] as const) {
    const baselineCost = await new Store({ DB: baseline } as never).monthlyCost(provider, monthNow);
    const indexedCost = await new Store({ DB: indexed } as never).monthlyCost(provider, monthNow);
    assert.equal(indexedCost, expected, provider);
    assert.equal(indexedCost, baselineCost, provider);
  }

  for (const [models, index] of [
    ["model GLOB 'openai/*'", 'requests_openai_started'],
    ["model GLOB 'claude-*'", 'requests_claude_started'],
    ["model GLOB 'gemini-*'", 'requests_gemini_started'],
  ] as const) {
    const plan = indexed.sql
      .prepare(`EXPLAIN QUERY PLAN ${monthlyCostSql(models)}`)
      .all(Date.UTC(2026, 10, 1), Date.UTC(2026, 11, 1)) as Array<{ detail: string }>;
    assert.ok(
      plan.some((step) => step.detail.includes(index)),
      JSON.stringify(plan),
    );
  }
});

/** The object's SQLite as the drill uses it (`ctx.storage.sql`): exec with bindings, then `one()`. */
class Scratch {
  readonly db = new DatabaseSync(':memory:');
  exec(query: string, ...bindings: (string | number | null)[]) {
    const statement = this.db.prepare(query);
    const rows = /^\s*SELECT/i.test(query) ? statement.all(...bindings) : (statement.run(...bindings), []);
    return { one: () => rows[0] as Record<string, unknown>, toArray: () => rows };
  }
  tables(): string[] {
    return this.db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
      .all()
      .map((table) => String(table.name));
  }
}

/** Every drill turn from `state` until one leaves no hurry: the state then, and the turns taken. */
async function drill(env: BackupEnv, scratch: Scratch, state: DrillState, now = NOW + DAY) {
  let current = state;
  for (let turn = 0; turn < 50; turn += 1) {
    const result = await drillTurn(env, scratch as unknown as SqlStorage, current, now + turn * 1000);
    assert.ok(result, 'a due drill takes a turn');
    current = result.state;
    if (result.wake === null) return { state: current, turns: turn + 1 };
    assert.ok(result.wake === now + turn * 1000 + 1000 || result.wake === now + turn * 1000 + DRILL_RETRY_DELAY_MS);
  }
  throw new Error('synthetic_drill_did_not_end');
}

async function drilledBackup(rows = 205, bodies = 25) {
  const fixture = environment();
  const scratch = new Scratch();
  onTestFinished(() => {
    fixture.db.sql.close();
    scratch.db.close();
  });
  for (let index = 0; index < rows; index += 1) {
    const saved = row(index, { content_expire_ms: index < bodies ? NOW + DAY : NOW - DAY });
    fixture.db.insert(saved);
    if (index < bodies)
      fixture.source.seed(saved.body_key, JSON.stringify({ input: `Synthetic drill input ${index}` }));
  }
  await finish(fixture.env);
  return { ...fixture, scratch, prefix: newBackup(NOW).prefix };
}

test('a drill restores the newest complete daily copy into a scratch table made from the live schema, a page per turn', async () => {
  const { env, backups, scratch, prefix } = await drilledBackup();
  // An older complete copy and a newer one without its marker: the drill takes the newest complete one.
  backups.seed('daily/2026-10-01/complete.json', '{}');
  backups.seed('daily/2026-10-29/requests/00000.ndjson.gz', '');
  const puts = backups.puts.length;
  const heads = backups.heads.length;
  const { state, turns } = await drill(env, scratch, newDrillState(NOW));
  assert.deepEqual(state.last, { ended_ms: NOW + DAY + (turns - 1) * 1000, outcome: 'ok', requests: 205, bodies: 25 });
  assert.equal(state.passed_ms, state.last.ended_ms);
  assert.equal(state.run, null);
  assert.equal(turns, 1 + 3 + 1, 'plan, one turn per page, check');
  assert.equal(backups.puts.length, puts, 'a drill never writes the copy');
  assert.ok(backups.heads.length - heads <= 3 + 25 + 1);
  assert.ok(backups.gets.every((key) => !key.startsWith('daily/2026-10-01/')));
  assert.deepEqual(scratch.tables(), [], 'the scratch table goes at the end');
  assert.ok(prefix);
  assert.deepEqual(drillReport(state, NOW + 2 * DAY), { failed: false, stale: false, passedAgeHours: 23 });
});

test('each fault of a copy ends the drill with its finding, and only those raise restore_drill_failed', async () => {
  const cases: [string, (fixture: Awaited<ReturnType<typeof drilledBackup>>) => void, DrillOutcome][] = [
    [
      'no copy',
      ({ backups }) => {
        backups.objects.clear();
      },
      'no_backup',
    ],
    [
      'a marker without its counts',
      ({ backups, prefix }) => {
        backups.seed(`${prefix}complete.json`, '{"requests":1}');
      },
      'manifest_invalid',
    ],
    [
      'a marker that is not JSON',
      ({ backups, prefix }) => {
        backups.seed(`${prefix}complete.json`, 'not json');
      },
      'manifest_invalid',
    ],
    ['a missing page', ({ backups, prefix }) => backups.objects.delete(pageKey(prefix, 1)), 'part_missing'],
    [
      'a page that is not gzip',
      ({ backups, prefix }) => {
        backups.seed(pageKey(prefix, 2), 'plain');
      },
      'gzip_invalid',
    ],
    [
      'a missing body',
      ({ backups, prefix }) => backups.objects.delete(bodyKey(prefix, row(3).body_key)),
      'part_missing',
    ],
    [
      'a truncated body',
      ({ backups, prefix }) => {
        backups.seed(bodyKey(prefix, row(4).body_key), '{}');
      },
      'size_mismatch',
    ],
    [
      'a marker with another count',
      ({ backups, prefix }) => {
        backups.seed(`${prefix}complete.json`, JSON.stringify({ ...marker(backups), requests: 204 }));
      },
      'count_mismatch',
    ],
  ];
  for (const [name, corrupt, outcome] of cases) {
    const fixture = await drilledBackup(205, 5);
    corrupt(fixture);
    const { state } = await drill(fixture.env, fixture.scratch, newDrillState(NOW));
    assert.equal(state.last?.outcome, outcome, name);
    assert.equal(state.passed_ms, null, name);
    assert.deepEqual(fixture.scratch.tables(), [], name);
    assert.equal(drillReport(state, NOW + 2 * DAY).failed, true, name);
  }
});

test('a line the restore would refuse or the live schema rejects is row_invalid, an id held twice a short count', async () => {
  const expired = { content_expire_ms: NOW - DAY };
  const lines: [string, string, DrillOutcome][] = [
    ['a running call', JSON.stringify(row(1, { state: 'running' })), 'row_invalid'],
    ['a missing log column', JSON.stringify({ id: 'synthetic-x', state: 'succeeded' }), 'row_invalid'],
    ['a missing required column', JSON.stringify({ ...row(6, expired), model: null }), 'row_invalid'],
    ['a column the restore cannot quote', JSON.stringify({ ...row(7, expired), 'bad-column': 1 }), 'row_invalid'],
    ['a nested value', JSON.stringify({ ...row(8, expired), app: { nested: true } }), 'row_invalid'],
    ['not JSON', '{', 'row_invalid'],
    ['an id held twice', JSON.stringify(row(0, expired)), 'count_mismatch'],
  ];
  for (const [name, line, outcome] of lines) {
    const fixture = await drilledBackup(3, 0);
    const page = present(fixture.backups.objects.get(pageKey(fixture.prefix, 0)));
    const text = new TextDecoder().decode(gunzipSync(page.bytes));
    fixture.backups.seed(pageKey(fixture.prefix, 0), '');
    present(fixture.backups.objects.get(pageKey(fixture.prefix, 0))).bytes = new Uint8Array(
      gzipSync(`${text}${line}\n`),
    );
    if (outcome === 'count_mismatch')
      fixture.backups.seed(
        `${fixture.prefix}complete.json`,
        JSON.stringify({ ...marker(fixture.backups), requests: 4 }),
      );
    const { state } = await drill(fixture.env, fixture.scratch, newDrillState(NOW));
    assert.equal(state.last?.outcome, outcome, name);
  }
});

test('a provider failure is tried again a minute later, and three in a row end the drill without a finding', async () => {
  const { env, backups, scratch } = await drilledBackup(3, 1);
  backups.failList = true;
  let state = newDrillState(NOW);
  for (let attempt = 1; attempt < DRILL_ATTEMPTS; attempt += 1) {
    const turn = present(await drillTurn(env, scratch as unknown as SqlStorage, state, NOW + attempt));
    assert.equal(turn.wake, NOW + attempt + DRILL_RETRY_DELAY_MS);
    assert.equal(turn.state.run?.failures, attempt);
    state = turn.state;
  }
  const last = present(await drillTurn(env, scratch as unknown as SqlStorage, state, NOW + DRILL_ATTEMPTS));
  assert.equal(last.state.last?.outcome, 'provider_error');
  assert.deepEqual(drillReport(last.state, NOW + DAY), { failed: false, stale: false, passedAgeHours: null });
  // A recovered provider resets the count: the drill goes on from the same turn.
  backups.failList = false;
  const resumed = await drill(env, scratch, { ...newDrillState(NOW), run: { ...present(state.run), failures: 2 } });
  assert.equal(resumed.state.last?.outcome, 'ok');
});

test('a copy pruned while the drill reads it is planned again, not reported', async () => {
  const { env, backups, scratch, prefix } = await drilledBackup(205, 0);
  const planned = present(await drillTurn(env, scratch as unknown as SqlStorage, newDrillState(NOW), NOW)).state;
  assert.equal(planned.run?.prefix, prefix);
  // Seven newer daily copies completed meanwhile and the prune took this one, a newer one is there.
  const newer = 'daily/2026-11-05/';
  for (const [key, value] of [...backups.objects])
    if (key.startsWith(prefix)) backups.objects.set(newer + key.slice(prefix.length), value);
  for (const key of [...backups.objects.keys()]) if (key.startsWith(prefix)) backups.objects.delete(key);
  const { state } = await drill(env, scratch, planned);
  assert.equal(state.last?.outcome, 'ok');
  assert.equal(state.last.requests, 205);
});

test('drills are due six days after a pass, daily after anything else, and go stale 7 days without a pass', () => {
  assert.ok(DRILL_PASS_INTERVAL_MS < DAILY_KEEP * DAY, 'the next drill runs while the proven copy is still kept');
  assert.ok(DRILL_STALE_MS <= DAILY_KEEP * DAY);
  const armed = newDrillState(NOW);
  assert.equal(drillDue(armed, NOW), true);
  const passed: DrillState = {
    ...armed,
    last: { ended_ms: NOW, outcome: 'ok', requests: 1, bodies: 0 },
    passed_ms: NOW,
  };
  assert.equal(drillDue(passed, NOW + DRILL_PASS_INTERVAL_MS - 1), false);
  assert.equal(drillDue(passed, NOW + DRILL_PASS_INTERVAL_MS), true);
  const failed: DrillState = { ...passed, last: { ...present(passed.last), outcome: 'part_missing' } };
  assert.equal(drillDue(failed, NOW + DRILL_RETRY_INTERVAL_MS - 1), false);
  assert.equal(drillDue(failed, NOW + DRILL_RETRY_INTERVAL_MS), true);
  assert.equal(
    drillDue(
      {
        ...failed,
        run: {
          started_ms: NOW,
          prefix: null,
          complete: null,
          page: 0,
          requests: 0,
          bodies: 0,
          body_bytes: 0,
          failures: 0,
        },
      },
      NOW,
    ),
    true,
  );
  assert.deepEqual(drillReport(null, NOW), { failed: false, stale: false, passedAgeHours: null });
  assert.equal(drillReport(armed, NOW + DRILL_STALE_MS).stale, false);
  assert.equal(drillReport(armed, NOW + DRILL_STALE_MS + 1).stale, true);
  assert.equal(drillReport(passed, NOW + DRILL_STALE_MS + 1).stale, true);
  assert.equal(
    drillReport({ ...passed, last: { ...present(passed.last), outcome: 'scratch_error' } }, NOW).failed,
    false,
  );
  assert.equal(drillReport(failed, NOW).failed, true);
});

test('the scratch table takes the live CREATE statement under its own name, and refuses another statement', () => {
  const live = new Database();
  onTestFinished(() => {
    live.sql.close();
  });
  const statement = present(
    live.sql.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'requests'").get(),
  ).sql as string;
  assert.match(scratchTableSql(statement), new RegExp(`^CREATE TABLE ${DRILL_TABLE} \\(`));
  assert.equal(scratchTableSql('CREATE TABLE "requests"(id TEXT)'), `CREATE TABLE ${DRILL_TABLE} (id TEXT)`);
  assert.throws(() => scratchTableSql('CREATE TABLE other (id TEXT)'));
});
