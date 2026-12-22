/**
 * object-kit.mts on a synthetic backup laid out as @ziyixi/backup-kit writes it, through a stand-in for
 * `wrangler r2 object get|put` (a bucket is a directory of objects by key) and an app tool made here, run as its owner
 * runs it. Each app's runtime tests run its own tool on a real backup.
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import { readObjectBackup } from '../object-kit.mts';

const FORMAT = 'example-backup-v1';
const BUCKET = 'example-backups';
const BACKUP = 'backups/2026-10-28T052300Z/';
const BLOB = Buffer.from(Array.from({ length: 256 }, (_, i) => i));
const KIT = dirname(dirname(fileURLToPath(import.meta.url)));

/** A stand-in for wrangler's `r2 object get|put <bucket>/<key> --file <path>` over `<root>/<bucket>/<key>`. */
const WRANGLER = `
import { appendFileSync, copyFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
const [root, , , verb, target, , file] = process.argv.slice(2);
const path = join(root, target);
appendFileSync(join(root, 'log'), verb + ' ' + target + '\\n');
try {
  if (verb === 'get') copyFileSync(path, file);
  else { mkdirSync(dirname(path), { recursive: true }); copyFileSync(file, path); }
} catch { process.exit(1); }
`;

const part = (root: string, key: string, rows: unknown[][]) => {
  const data = gzipSync(`${rows.map((row) => JSON.stringify(row)).join('\n')}\n`);
  const file = join(root, 'parts', key);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, data);
  return { key, rows: rows.length, bytes: data.length, sha256: createHash('sha256').update(data).digest('hex') };
};

/** A backup in `root`: a table by rowid in two parts, one by key, and the KV keys. */
function made(root: string) {
  const work = [
    part(root, `${BACKUP}tables/work/00001.ndjson.gz`, [
      [1, 'w1', "Synthetic “work” it's 汉字\n", { blob: BLOB.toString('base64') }, 0.30000000000000004],
    ]),
    part(root, `${BACKUP}tables/work/00002.ndjson.gz`, [[7, 'w2', '', null, -1]]),
  ];
  const flow = [part(root, `${BACKUP}tables/flow/00001.ndjson.gz`, [['2026-10-01', 'p2', 9007199254740991]])];
  const kv = [
    part(root, `${BACKUP}kv/00001.ndjson.gz`, [
      ['last_tool_at', 1793000000000],
      ['last_request', { phase: 'accepted' }],
    ]),
  ];
  return {
    format: FORMAT,
    started_at: '2026-10-28T05:23:00Z',
    created_at: '2026-10-28T05:23:02Z',
    schema_version: 3,
    tables: [
      {
        name: 'work',
        sql: 'CREATE TABLE work (id TEXT PRIMARY KEY, title TEXT, data BLOB, score REAL)',
        columns: ['rowid', 'id', 'title', 'data', 'score'],
        rows: 2,
        parts: work,
      },
      {
        name: 'flow',
        sql: 'CREATE TABLE flow (day TEXT, label TEXT, n INTEGER, PRIMARY KEY (day, label)) WITHOUT ROWID',
        columns: ['day', 'label', 'n'],
        rows: 1,
        parts: flow,
      },
    ],
    kv: { rows: 2, parts: kv },
  };
}

const places: string[] = [];
afterEach(() => {
  for (const place of places.splice(0)) rmSync(place, { recursive: true, force: true });
});

/** A checked-out app whose tool is one call of objectTool, a backup in `source`, and a bucket that holds it. */
function place() {
  const root = mkdtempSync(join(tmpdir(), 'object-kit-'));
  places.push(root);
  const repository = join(root, 'repository');
  const tool = join(repository, 'example', 'tools', 'backup-restore.ts');
  mkdirSync(dirname(tool), { recursive: true });
  for (const file of ['object-kit.mts', 'restore-kit.mts'])
    cpSync(join(KIT, file), join(repository, 'tools', 'backup-restore', file), { dereference: true });
  writeFileSync(
    tool,
    `import { objectTool } from '../../tools/backup-restore/object-kit.mts';
objectTool(import.meta.url, { format: '${FORMAT}', bucket: '${BUCKET}' });
`,
  );
  const source = join(root, 'source');
  mkdirSync(source);
  const manifest = made(source);
  const bucket = join(root, 'r2');
  const stored = (key: string) => join(bucket, BUCKET, key);
  const write = (value: unknown) => {
    for (const file of [join(source, 'manifest.json'), stored(`${BACKUP}manifest.json`)]) {
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, JSON.stringify(value));
    }
  };
  write(manifest);
  cpSync(join(source, 'parts'), join(bucket, BUCKET), { recursive: true });
  writeFileSync(stored('latest.json'), JSON.stringify({ key: BACKUP }));
  const stub = join(root, 'wrangler.mjs');
  writeFileSync(stub, WRANGLER);
  const run = (...args: string[]) =>
    spawnSync(
      process.env.JS_BINARY__NODE_BINARY ?? process.execPath,
      ['--preserve-symlinks-main', tool, ...args, ...['--local', '--wrangler', `node ${stub} ${bucket}`]],
      { encoding: 'utf8' },
    );
  const log = () => readFileSync(join(bucket, 'log'), 'utf8').trim().split('\n');
  return { root, repository, source, bucket, stored, manifest, write, run, log };
}

/** `file` with one byte of its middle changed. */
function damage(file: string): void {
  const data = readFileSync(file);
  data.writeUInt8(data.readUInt8(data.length >> 1) ^ 1, data.length >> 1);
  writeFileSync(file, data);
}
const mode = (file: string) => statSync(file).mode & 0o777;

test('download fetches the newest or the named backup owner-only and checks every part', () => {
  const p = place();
  const out = join(p.root, 'restore');
  const downloaded = p.run('download', '--out', out);
  assert.equal(downloaded.status, 0, downloaded.stderr);
  assert.equal(
    downloaded.stdout,
    `backup ${BACKUP}\nPASS work rows=2 parts=2\nPASS flow rows=1 parts=1\nPASS kv rows=2 parts=1\ndownload PASS\n`,
  );
  assert.deepEqual([mode(out), mode(join(out, 'manifest.json'))], [0o700, 0o600]);
  assert.equal(mode(join(out, 'parts', `${BACKUP}kv/00001.ndjson.gz`)), 0o600);
  assert.equal(p.log()[0], `get ${BUCKET}/latest.json`);
  rmSync(join(p.bucket, 'log'));
  assert.equal(p.run('download', '--out', join(p.root, 'named'), '--backup', BACKUP.slice(0, -1)).status, 0);
  assert.equal(p.log()[0], `get ${BUCKET}/${BACKUP}manifest.json`);

  const verified = p.run('verify', '--in', out);
  assert.equal(
    verified.stdout,
    `backup ${BACKUP} schema_version=3 created_at=2026-10-28T05:23:02Z\nPASS work rows=2\nPASS flow rows=1\nPASS kv rows=2\nverify PASS\n`,
  );
});

test('a damaged, missing or stray part, another format, wrong counts and the repository are refused', () => {
  const p = place();
  const [work, flow] = p.manifest.tables;
  assert.ok(work && flow);
  const cases: [RegExp, unknown][] = [
    [/format is not example-backup-v1/, { ...p.manifest, format: 'other-backup-v1' }],
    [/work: parts hold 2 rows, manifest says 3/, { ...p.manifest, tables: [{ ...work, rows: 3 }, flow] }],
    [
      /a row does not match the manifest's columns/,
      { ...p.manifest, tables: [{ ...work, columns: ['rowid', 'id'] }, flow] },
    ],
    [
      /a part key leaves the backup/,
      { ...p.manifest, tables: [{ ...work, parts: [{ ...work.parts[0], key: 'backups/2020-01-05T052300Z/x' }] }] },
    ],
    [/the manifest names another backup/, { ...p.manifest, started_at: '2026-10-27T05:23:00Z' }],
  ];
  for (const [message, manifest] of cases) {
    p.write(manifest);
    const refused = p.run('download', '--out', join(p.root, 'refused'));
    assert.equal(refused.status, 1);
    assert.match(refused.stderr, message);
  }
  p.write(p.manifest);
  const key = `${BACKUP}tables/work/00002.ndjson.gz`;
  damage(p.stored(key));
  assert.match(p.run('download', '--out', join(p.root, 'damaged')).stderr, /work\/00002\S+ SHA-256 differs/);
  rmSync(join(p.source, 'parts', key));
  assert.throws(() => readObjectBackup(p.source, FORMAT), /work\/00002\.ndjson\.gz: missing/);
  const inside = join(p.repository, 'example', 'restore');
  assert.match(p.run('download', '--out', inside).stderr, /inside the repository/);
  assert.equal(existsSync(inside), false);
  assert.match(
    p.run('download', '--out', join(p.root, 'odd'), '--backup', '../x').stderr,
    /not a prefix like backups\//,
  );
});

test('sqlite loads every value as it was stored into a new owner-only file', () => {
  const p = place();
  const out = join(p.root, 'store.sqlite');
  const loaded = p.run('sqlite', '--in', p.source, '--out', out);
  assert.equal(loaded.status, 0, loaded.stderr);
  assert.equal(loaded.stdout, 'PASS work rows=2/2\nPASS flow rows=1/1\nPASS kv rows=2/2\nsqlite PASS\n');
  assert.equal(mode(out), 0o600);
  const db = new DatabaseSync(out);
  const rows = (query: string) =>
    db
      .prepare(query)
      .all()
      .map((row) => ({ ...row }));
  assert.deepEqual(rows('SELECT rowid AS r, id, title, hex(data) AS data, score FROM work ORDER BY r'), [
    {
      r: 1,
      id: 'w1',
      title: "Synthetic “work” it's 汉字\n",
      data: BLOB.toString('hex').toUpperCase(),
      score: 0.30000000000000004,
    },
    { r: 7, id: 'w2', title: '', data: '', score: -1 },
  ]);
  assert.deepEqual(rows('SELECT n FROM flow'), [{ n: 9007199254740991 }]);
  assert.deepEqual(rows('SELECT key, value FROM kv ORDER BY key'), [
    { key: 'last_request', value: '{"phase":"accepted"}' },
    { key: 'last_tool_at', value: '1793000000000' },
  ]);
  db.close();
  assert.match(p.run('sqlite', '--in', p.source, '--out', out).stderr, /the output exists/);
});

test('upload puts the parts, then the manifest, and never rewrites a complete backup', () => {
  const p = place();
  const uploaded = p.run('upload', '--in', p.source, '--bucket', 'example-restore');
  assert.equal(uploaded.status, 0, uploaded.stderr);
  assert.match(uploaded.stdout, /\nput 4 parts and the manifest into example-restore\nupload PASS\n$/);
  const parts = [...p.manifest.tables.flatMap((table) => table.parts), ...p.manifest.kv.parts];
  assert.deepEqual(p.log(), [
    `get example-restore/${BACKUP}manifest.json`,
    ...parts.map((entry) => `put example-restore/${entry.key}`),
    `put example-restore/${BACKUP}manifest.json`,
  ]);
  for (const { key } of parts)
    assert.deepEqual(readFileSync(join(p.bucket, 'example-restore', key)), readFileSync(join(p.source, 'parts', key)));
  assert.match(p.run('upload', '--in', p.source).stderr, /already holds backups\/2026-10-28T052300Z\/ complete/);
  assert.match(p.run('upload', '--in', p.source, '--bucket', 'Not_A_Bucket').stderr, /not a bucket name/);
});

test('the files a manifest names are fetched, checked and put before the parts', () => {
  const p = place();
  const files = ['captures/shop/a.json', 'images/b.jpg'].map((key, index) => {
    const data = Buffer.from(`synthetic file ${String(index)}`);
    for (const file of [join(p.source, 'evidence', key), p.stored(`evidence/${key}`)]) {
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, data);
    }
    return { key, sha256: createHash('sha256').update(data).digest('hex'), bytes: data.length };
  });
  const evidence = { root: 'evidence/', objects: files, missing: ['captures/shop/lost.json'] };
  p.write({ ...p.manifest, evidence });
  const out = join(p.root, 'restore');
  const downloaded = p.run('download', '--out', out);
  assert.equal(downloaded.status, 0, downloaded.stderr);
  assert.match(downloaded.stdout, /\nPASS evidence files=2 missing_in_backup=1\ndownload PASS\n$/);
  assert.equal(mode(join(out, 'evidence', 'images/b.jpg')), 0o600);

  const uploaded = p.run('upload', '--in', out, '--bucket', 'example-restore');
  assert.match(uploaded.stdout, /\nput 2 files, 4 parts and the manifest into example-restore\nupload PASS\n$/);
  const puts = p.log().filter((line) => line.startsWith('put '));
  assert.deepEqual(
    puts.slice(0, 2),
    files.map(({ key }) => `put example-restore/evidence/${key}`),
  );
  assert.equal(puts.at(-1), `put example-restore/${BACKUP}manifest.json`);

  damage(join(out, 'evidence', 'images/b.jpg'));
  assert.match(p.run('verify', '--in', out).stderr, /evidence\/images\/b\.jpg: SHA-256 or size differs/);
  rmSync(join(out, 'evidence', 'images/b.jpg'));
  assert.match(p.run('upload', '--in', out).stderr, /evidence\/images\/b\.jpg: missing/);
  p.write({ ...p.manifest, evidence: { ...evidence, objects: [{ ...files[0], key: '../outside' }] } });
  assert.match(p.run('download', '--out', join(p.root, 'stray')).stderr, /a file key leaves the download directory/);
});
