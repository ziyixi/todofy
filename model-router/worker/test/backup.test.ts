/**
 * Model Router's part of its backup (src/backup.ts, drill.ts) in Node: which requests' texts are kept and
 * what a line of them is, the drill's scratch table, and what the owner's restore tool refuses. The job, its retries and its cleanup are packages/backup-kit's and tested there;
 * runtime/backup.test.ts runs a whole backup, its drill and its restore on real D1 and R2.
 */
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { expect, it, onTestFinished, vi } from 'vitest';
import * as kit from '@ziyixi/backup-kit';
import { keepsText, readText, routerBackup, type BackupEnv } from '../src/backup.ts';
import { DRILL_PACE, DrillTable, SCRATCH_KEY, scratchTableSql } from '../src/drill.ts';
import { putTexts, readBackup, RestoreError } from '../../tools/backup-restore.ts';

import { Store } from '../src/store.ts';
import type { Env } from '../src/types.ts';
import { Upkeep } from '../src/upkeep.ts';

const DAY = 86_400_000;

it('says which requests were recorded with their text, in the present records and the first ones', () => {
  const kept = [{ generation: {}, content_available: true }, {}, { content_unavailable: false }];
  const none = [{ generation: {} }, { generation: {}, content_available: false }, { content_unavailable: true }];
  expect(kept.map((record) => keepsText(JSON.stringify(record)))).toEqual([true, true, true]);
  expect(none.map((record) => keepsText(JSON.stringify(record)))).toEqual([false, false, false]);
});

it("reads a text's line only when it is a key of a request and its text", () => {
  const line = ['requests/newsletter/a-1.json', '{"input":"Synthetic “input”"}'];
  expect(readText(JSON.stringify(line))).toEqual(line);
  for (const other of [[], [line[0]], [...line, ''], [line[0], 1], ['../a.json', ''], ['requests/a/b/c.json', ''], {}])
    expect(readText(JSON.stringify(other)), JSON.stringify(other)).toBeNull();
});

it("makes the scratch table from the live table's own statement, and from no other", () => {
  for (const name of ['requests', '"requests"', '`requests`', '[requests]'])
    expect(scratchTableSql(`CREATE TABLE ${name} (id TEXT PRIMARY KEY)`)).toBe(
      'CREATE TABLE drill_requests (id TEXT PRIMARY KEY)',
    );
  for (const other of [null, undefined, '', 'CREATE TABLE requests2 (id TEXT)', 'CREATE VIEW requests AS SELECT 1'])
    expect(scratchTableSql(other)).toBeNull();
});

it('repeats a passed drill while the backup it proved is still one of the seven', () => {
  expect(DRILL_PACE).toEqual({ intervalMs: 6 * DAY, staleMs: 7 * DAY });
});

/** A download of one request and one text, as the tool keeps it, with `changes` to its manifest or its text's key. */
function download({ format = 'model-router-backup-v2', key = 'requests/todofy/a.json' } = {}): string {
  const root = mkdtempSync(join(tmpdir(), 'router-restore-'));
  onTestFinished(() => {
    rmSync(root, { recursive: true, force: true });
  });
  const part = (name: string, row: unknown[]) => {
    const data = gzipSync(`${JSON.stringify(row)}\n`);
    const path = `backups/2026-12-23T044700Z/${name}/00000.ndjson.gz`;
    mkdirSync(dirname(join(root, 'parts', path)), { recursive: true });
    writeFileSync(join(root, 'parts', path), data);
    return { name, rows: 1, parts: [{ key: path, rows: 1, sha256: createHash('sha256').update(data).digest('hex') }] };
  };
  const columns = ['id', 'body_key'];
  const requests = { ...part('requests', ['a', 'requests/todofy/a.json']), columns };
  const router = { schema_version: '0010_settings.sql', tables: [requests], files: part('bodies', [key, 'text']) };
  writeFileSync(join(root, 'manifest.json'), JSON.stringify({ format, router }));
  return root;
}

it('restores only a backup of this format whose texts are its own requests’, and never into a production bucket', () => {
  const backup = readBackup(download());
  expect(backup.requests).toEqual([['a', 'requests/todofy/a.json']]);
  expect([...backup.texts]).toEqual([['requests/todofy/a.json', 'text']]);
  expect(() => readBackup(download({ format: 'model-router-backup-v1' }))).toThrow(RestoreError);
  expect(() => readBackup(download({ key: 'requests/todofy/b.json' }))).toThrow(/not one of the backup's requests/);
  const put = () => {
    throw new Error('nothing is written');
  };
  for (const name of ['model-router-request-bodies', 'model-router-backups'])
    expect(() => putTexts(backup, { name, put }, '/nowhere/text.json')).toThrow(/production bucket/);
});

it('keeps an expiring week in insertion order and resumes a byte-limited page at the last text read', async () => {
  const rows = ['a', 'b'].map((id, i) => ({
    id,
    started_ms: i + 1,
    body_key: `requests/demo/${id}.json`,
    generation_json: '{}',
  }));
  const env = {
    DB: {
      prepare: () => ({
        bind: (_after: number, id: string) => ({
          all: () => Promise.resolve({ results: rows.filter((row) => row.id > id) }),
        }),
      }),
    },
    REQUEST_BODIES: { get: () => Promise.resolve({ text: () => Promise.resolve('x'.repeat(524_288)) }) },
  } as unknown as BackupEnv;
  const configure = vi.spyOn(kit, 'd1Backup');
  onTestFinished(() => {
    configure.mockRestore();
  });
  routerBackup(env);
  const options = configure.mock.calls[0]?.[1];
  expect(options).toMatchObject({ expires: true, keep: 7, order: 'rowid' });
  const files = options?.files;
  if (!files) throw new Error('missing backup texts');
  const first = await files.read(null, DAY);
  expect(first.rows).toHaveLength(1);
  expect(first).toMatchObject({ last: [1, 'a'], end: false });
  const second = await files.read(first.last, DAY);
  expect(second).toMatchObject({ last: [2, 'b'], end: true });
  expect(second.rows).toHaveLength(1);
});

function scratchFixture(textKey: string, count: number) {
  const prefix = 'backups/2026-12-01T004500Z/';
  const data = gzipSync(JSON.stringify([textKey, 'synthetic']) + '\n');
  const part = { rows: 1, bytes: data.byteLength, sha256: createHash('sha256').update(data).digest('hex') };
  const parts = Array.from({ length: count }, (_, n) => ({
    ...part,
    key: prefix + 'bodies/' + String(n) + '.ndjson.gz',
  }));
  const values = new Map<string, unknown>();
  const storage = {
    kv: {
      get: (key: string) => structuredClone(values.get(key)),
      put: (key: string, value: unknown) => values.set(key, structuredClone(value)),
    },
    sql: { exec: () => ({ one: () => ({ n: 0 }), toArray: () => [] }) },
    transactionSync: <T>(fn: () => T) => fn(),
  } as unknown as DurableObjectStorage;
  const env = {
    DB: {},
    REQUEST_BODIES: {},
    BACKUPS: { get: () => Promise.resolve({ arrayBuffer: () => Promise.resolve(Uint8Array.from(data).buffer) }) },
  } as unknown as Env;
  const scratch = new DrillTable(storage, env, routerBackup(env));
  const state = {
    backup: prefix,
    phase: 'running',
    drill: true,
    loaded: {},
    error_code: '',
    verification: null,
    parts,
    next: 0,
    errors: 0,
    next_at: 0,
  };
  values.set(SCRATCH_KEY, state);
  return { storage, env, values, scratch, state, part };
}

it('finishes every page of a drill and checks the text record format', async () => {
  const { scratch } = scratchFixture('requests/demo/a.json', 11);
  await scratch.step(0);
  expect(await scratch.drillState()).toMatchObject({ phase: 'running', loaded: { bodies: 10 } });
  await scratch.step(scratch.due());
  expect(await scratch.drillState()).toMatchObject({ phase: 'done', loaded: { bodies: 11 } });
  const broken = scratchFixture('unrelated/a.json', 1).scratch;
  for (let i = 0; i < kit.RESTORE_MAX_ERRORS; i++) await broken.step(broken.due());
  expect(await broken.drillState()).toMatchObject({ phase: 'failed', error_code: 'part_unreadable' });
});

it('verifies against what is in SQLite even if the loader reported a completed part', async () => {
  const { state, part, values, scratch } = scratchFixture('requests/demo/a.json', 1);
  values.set(SCRATCH_KEY, {
    ...state,
    parts: [{ ...part, key: state.backup + 'requests/1.ndjson.gz' }, ...state.parts],
    next: 1,
    loaded: { requests: 1 },
  });
  await scratch.step(0);
  expect((await scratch.drillState())?.verification).toMatchObject([
    { name: 'requests', expected: 1, restored: 0, ok: false },
    { name: 'bodies', expected: 1, restored: 1, ok: true },
  ]);
});

it('schedules the next check of an expiring copy six days after success', () => {
  const { env, storage, values, state } = scratchFixture('requests/demo/a.json', 1);
  const upkeep = new Upkeep(storage, env, new Store(env));
  expect(upkeep['drillDue'](DAY)).toBe(Infinity);
  values.set(kit.BACKUP_KEY, { status: 'ok', last_key: state.backup, last_backup_at: DAY, since: DAY });
  values.set(kit.DRILL_KEY, { since: DAY, running: null, last: { finished_at: DAY, code: '' } });
  expect(upkeep['drillDue'](2 * DAY)).toBe(7 * DAY);
});
