/**
 * Model Router's part of its backup (src/backup.ts, drill.ts, upkeep.ts) in Node: which requests' texts are kept and
 * what a line of them is, the drill's scratch table, the one-time end of the former backups' state, and what the owner's
 * restore tool refuses. The job, its retries and its cleanup are packages/backup-kit's and tested there;
 * runtime/backup.test.ts runs a whole backup, its drill and its restore on real D1 and R2.
 */
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { gzipSync } from 'node:zlib';
import { expect, it, onTestFinished } from 'vitest';
import { keepsText, readText } from '../src/backup.ts';
import { DRILL_PACE, scratchTableSql } from '../src/drill.ts';
import { forgetFormerBackups } from '../src/upkeep.ts';
import { putTexts, readBackup, RestoreError } from '../../tools/backup-restore.ts';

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

it("drops the former backups' state once, and nothing of this release's", () => {
  const db = new DatabaseSync(':memory:');
  onTestFinished(() => {
    db.close();
  });
  const values = new Map<string, unknown>([
    ['backup', { phase: 'bodies' }],
    ['last-backup', { time: 1 }],
    ['daily-prune', { doomed: null }],
    ['restore-drill', {}],
    ['conversations/a', {}],
  ]);
  const storage = {
    kv: { delete: (key: string) => values.delete(key) },
    sql: {
      exec(query: string) {
        const rows = db.prepare(query).all();
        return { toArray: () => rows };
      },
    },
  } as unknown as Parameters<typeof forgetFormerBackups>[0];
  const tables = () => db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all();
  db.exec('CREATE TABLE op_runs(run_id TEXT, cursor TEXT); CREATE TABLE ops_pause(until INTEGER);');
  forgetFormerBackups(storage);
  expect([...values.keys()]).toEqual(['conversations/a']);
  expect(tables()).toEqual([]);

  // This release's ledger has no cursor, so its own state stays.
  db.exec('CREATE TABLE op_runs(run_id TEXT)');
  values.set('backup', { status: 'done' });
  forgetFormerBackups(storage);
  expect([...values.keys()]).toEqual(['conversations/a', 'backup']);
  expect(tables()).toHaveLength(1);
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
