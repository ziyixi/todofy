// node --test tools/backup-restore/test/*.test.mts. The kit's own checks over a temporary directory: options, keys,
// bucket names, SQL literals, a download's parts against their manifest entries, the backup a download chooses, the
// owner-only outputs outside the repository, the restore target's config, wrangler through a stand-in, and the D1
// apps' download and config commands with an app's own backup prefixes. The apps' tool tests
// (<app>/tools/test/backup-restore.test.mjs) run each tool's commands end to end. Synthetic rows only.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { gzipSync } from 'node:zlib';

import {
  appDirectory,
  bucketOf,
  bucketThrough,
  chosenBackup,
  d1Commands,
  d1Query,
  familyRows,
  fetchParts,
  option,
  privateDirectory,
  privateText,
  readManifestFile,
  required,
  RestoreError,
  restoreConfig,
  safeKey,
  sqlLiteral,
  stderrTail,
  type Bucket,
  type D1Section,
} from '../restore-kit.mts';

const KIT = dirname(dirname(fileURLToPath(import.meta.url)));
const PREFIX = 'backups/2026-10-28T052300Z/';

const refused = (pattern: RegExp) => (error: unknown) => error instanceof RestoreError && pattern.test(error.message);

function scratch(): { root: string; app: string; cleanup: () => void } {
  // An app beside a repository root of its own, so that "inside the repository" is this temporary tree.
  const repository = mkdtempSync(join(realpathSync(tmpdir()), 'restore-kit-'));
  const app = join(repository, 'app');
  mkdirSync(app);
  return {
    root: join(repository, '..', `${repository.split('/').at(-1) ?? ''}-out`),
    app,
    cleanup: () => rmSync(repository, { recursive: true, force: true }),
  };
}

function part(root: string, key: string, rows: unknown[], text?: string | Uint8Array) {
  const data = gzipSync(text ?? rows.map((row) => `${JSON.stringify(row)}\n`).join(''));
  mkdirSync(dirname(join(root, 'parts', key)), { recursive: true });
  writeFileSync(join(root, 'parts', key), data);
  return { key, rows: rows.length, sha256: createHash('sha256').update(data).digest('hex') };
}

test('options, keys, bucket names and SQL literals', () => {
  assert.equal(option(['--out', 'x'], '--out'), 'x');
  assert.equal(option([], '--out'), undefined);
  assert.equal(required(['--in', 'y'], 'verify', '--in'), 'y');
  assert.throws(() => required([], 'verify', '--in'), refused(/^verify needs --in$/));
  for (const key of [`${PREFIX}t/00001.ndjson.gz`, 'images/a.jpg']) assert.equal(safeKey(key), true, key);
  for (const key of ['', '/etc/passwd', 'a/../b', 'a\\b', 7]) assert.equal(safeKey(key), false, String(key));
  assert.equal(bucketOf([], 'app-backups'), 'app-backups');
  assert.equal(bucketOf(['--bucket', 'other-backups'], 'app-backups'), 'other-backups');
  for (const args of [[], ['--bucket', 'Bad_Name'], ['--bucket', 'ab']])
    assert.throws(() => bucketOf(args), refused(/--bucket is not a bucket name/));
  assert.equal(sqlLiteral(null), 'NULL');
  assert.equal(sqlLiteral(-1.5), '-1.5');
  assert.equal(sqlLiteral("it's 'so'"), "'it''s ''so'''");
  assert.equal(sqlLiteral('a\0b'), "CAST(X'610062' AS TEXT)");
  assert.throws(() => sqlLiteral(Infinity), refused(/unsupported value type number/));
  assert.throws(() => sqlLiteral({}), refused(/unsupported value type object/));
});

test("a family's rows are checked part by part against the manifest", () => {
  const root = mkdtempSync(join(tmpdir(), 'restore-kit-parts-'));
  try {
    const first = part(root, `${PREFIX}t/00001.ndjson.gz`, [
      [1, 'a'],
      [2, 'b'],
    ]);
    const second = part(root, `${PREFIX}t/00002.ndjson.gz`, [[3, null]]);
    const family = { name: 't', width: 2, rows: 3, parts: [first, second] };
    assert.deepEqual(familyRows(root, family, { within: PREFIX }), [
      [1, 'a'],
      [2, 'b'],
      [3, null],
    ]);
    assert.throws(() => familyRows(root, { ...family, rows: 4 }), refused(/^t: parts hold 3 rows, manifest says 4$/));
    assert.throws(
      () => familyRows(root, { ...family, width: 3 }),
      refused(/00001\.ndjson\.gz: a row does not match the manifest's columns/),
    );
    assert.throws(
      () => familyRows(root, family, { value: (value) => value !== null }),
      refused(/00002\.ndjson\.gz: a row does not match/),
    );
    assert.throws(
      () => familyRows(root, { ...family, parts: [{ ...first, rows: 5 }, second] }),
      refused(/2 rows, manifest says 5/),
    );
    assert.throws(
      () => familyRows(root, { ...family, parts: [{ ...first, sha256: '0'.repeat(64) }] }),
      refused(/SHA-256 differs from the manifest/),
    );
    assert.throws(
      () => familyRows(root, { ...family, parts: [{ ...first, key: `${PREFIX}t/00009.ndjson.gz` }] }),
      refused(/00009\.ndjson\.gz: missing/),
    );
    assert.throws(
      () => familyRows(root, { ...family, parts: [{ ...first, key: '../x' }] }),
      refused(/a part key leaves the download directory/),
    );
    assert.throws(
      () => familyRows(root, family, { within: 'backups/2026-10-29T000000Z/' }),
      refused(/a part key leaves the backup/),
    );
    const broken = part(root, `${PREFIX}t/00003.ndjson.gz`, [], 'not json\n');
    assert.throws(
      () => familyRows(root, { ...family, rows: 0, parts: [broken] }),
      refused(/not a readable gzip NDJSON part/),
    );
    // Valid JSON after lossy decoding would otherwise restore a different value.
    const invalid = part(root, `${PREFIX}t/00005.ndjson.gz`, [[1, 'x']], Buffer.from('[1,"\xff"]\n', 'latin1'));
    assert.throws(
      () => familyRows(root, { ...family, rows: 1, parts: [invalid] }),
      refused(/not a readable gzip NDJSON part/),
    );
    writeFileSync(join(root, 'parts', `${PREFIX}t/00004.ndjson.gz`), 'plain');
    const plain = {
      key: `${PREFIX}t/00004.ndjson.gz`,
      rows: 0,
      sha256: createHash('sha256').update('plain').digest('hex'),
    };
    assert.throws(
      () => familyRows(root, { ...family, rows: 0, parts: [plain] }),
      refused(/not a readable gzip NDJSON part/),
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('the backup a download chooses: --backup, or the one latest.json names', () => {
  const root = mkdtempSync(join(tmpdir(), 'restore-kit-choose-'));
  try {
    const fetched: string[] = [];
    const bucket: Bucket = {
      name: 'app-backups',
      get: (key, path) => {
        fetched.push(key);
        writeFileSync(path, JSON.stringify({ key: PREFIX.slice(0, -1) }));
      },
      put: () => undefined,
      has: () => false,
    };
    assert.equal(chosenBackup([], root, bucket), PREFIX);
    assert.deepEqual(fetched, ['latest.json']);
    assert.equal(chosenBackup(['--backup', `${PREFIX}//`], root, bucket), PREFIX);
    assert.throws(
      () => chosenBackup(['--backup', 'manual/2026-10-28T052300Z'], root, bucket),
      refused(/not a prefix like backups\/2026-10-28T052300Z\//),
    );
    assert.equal(
      chosenBackup(['--backup', 'manual/2026-10-28T052300Z'], root, bucket, /^(?:backups|manual)\/[0-9TZ-]+\/$/),
      'manual/2026-10-28T052300Z/',
    );
    const keys: string[] = [];
    fetchParts({ ...bucket, get: (key) => keys.push(key) }, root, PREFIX, [`${PREFIX}t/00001.ndjson.gz`]);
    assert.deepEqual(keys, [`${PREFIX}t/00001.ndjson.gz`]);
    for (const key of ['backups/2026-10-29T000000Z/t/00001.ndjson.gz', `${PREFIX}../x`])
      assert.throws(() => fetchParts(bucket, root, PREFIX, [key]), refused(/a part key leaves the backup/), key);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('downloads and outputs are owner-only and never inside the repository', async () => {
  const { root, app, cleanup } = scratch();
  try {
    const directory = privateDirectory(app, root);
    assert.equal(statSync(directory).mode & 0o777, 0o700);
    assert.throws(
      () => privateDirectory(app, join(app, 'restore')),
      refused(/the download directory is inside the repository/),
    );
    // A real app's repository is its parent: the tool's own checkout.
    assert.throws(() => privateDirectory(KIT, join(dirname(KIT), 'restore')), refused(/inside the repository/));
    const out = join(directory, 'restore.sql');
    await privateText(app, out, 'SELECT 1;\n');
    assert.equal(readFileSync(out, 'utf8'), 'SELECT 1;\n');
    assert.equal(statSync(out).mode & 0o777, 0o600);
    await assert.rejects(
      privateText(app, out, 'again'),
      refused(/the output exists or cannot be created; nothing was written/),
    );
    assert.equal(readFileSync(out, 'utf8'), 'SELECT 1;\n');
    await assert.rejects(
      privateText(app, join(app, 'restore.sql'), 'x'),
      refused(/the output is inside the repository/),
    );
    // A path outside whose directory links into the repository is inside it.
    symlinkSync(app, join(directory, 'link'));
    await assert.rejects(
      privateText(app, join(directory, 'link', 'restore.sql'), 'x'),
      refused(/the output is inside the repository/),
    );
    rmSync(directory, { recursive: true, force: true });
  } finally {
    cleanup();
  }
});

test("the restore target's config names only the new database and refuses production", () => {
  const { app, cleanup } = scratch();
  try {
    const account = 'a'.repeat(32);
    const live = '11111111-2222-3333-4444-555555555555';
    writeFileSync(
      join(app, 'wrangler.toml'),
      [
        'name = "app"',
        `account_id = "${account}"`,
        '',
        '[[d1_databases]]',
        'binding = "DB"',
        'database_name = "app-db"',
        `database_id = "${live}"`,
        '',
        '[vars]',
        'X = "1"',
        '',
      ].join('\n'),
    );
    const id = '66666666-7777-8888-9999-AAAAAAAAAAAA';
    const config = restoreConfig(app, 'app-restore', id);
    assert.match(config, /^# The restore target of app\/tools\/backup-restore\.ts config \(app\/docs\/backup\.md\)/);
    assert.match(config, new RegExp(`^account_id = "${account}"$`, 'm'));
    assert.match(config, /^database_name = "app-restore"$/m);
    assert.match(config, new RegExp(`^database_id = "${id.toLowerCase()}"$`, 'm'));
    assert.match(
      config,
      new RegExp(`^migrations_dir = ${JSON.stringify(join(app, 'migrations')).replaceAll('/', '\\/')}$`, 'm'),
    );
    assert.doesNotMatch(config, /\[vars\]|^name =/m);
    assert.throws(() => restoreConfig(app, 'app-restore', live), refused(/that is the production database/));
    assert.throws(() => restoreConfig(app, 'app-db', id), refused(/that is the production database/));
    assert.throws(
      () => restoreConfig(app, 'app-restore', 'not-a-uuid'),
      refused(/--database-id is not a D1 database id/),
    );
    assert.throws(
      () => restoreConfig(app, 'App Restore', id),
      refused(/--database-name must be the new database's name/),
    );
    writeFileSync(join(app, 'wrangler.toml'), 'name = "app"\n');
    assert.throws(() => restoreConfig(app, 'app-restore', id), refused(/has no account_id or DB database/));
  } finally {
    cleanup();
  }
});

test("wrangler runs in the app's directory through --wrangler, never echoing its output", () => {
  const { app, cleanup } = scratch();
  try {
    // A stand-in that logs its arguments and directory, answers d1 execute with a fixed result, and fails on demand.
    const fake = join(app, 'wrangler.mjs');
    writeFileSync(
      fake,
      [
        "import { appendFileSync, writeFileSync } from 'node:fs';",
        'const args = process.argv.slice(2);',
        "appendFileSync(process.env.KIT_LOG, `${process.cwd()} ${args.join(' ')}\\n`);",
        "if (process.env.KIT_FAIL) { console.error('secret detail'); process.exit(1); }",
        "if (args[0] === 'r2' && args[2] === 'get') writeFileSync(args[args.indexOf('--file') + 1], 'object');",
        "if (args[0] === 'd1') console.log(JSON.stringify(args.includes('odd') ? [{}] : [{ results: [{ n: 2 }] }]));",
      ].join('\n'),
    );
    chmodSync(fake, 0o700);
    const log = join(app, 'calls.log');
    process.env.KIT_LOG = log;
    const wrangler = ['--wrangler', `${process.execPath} ${fake}`];
    const bucket = bucketThrough(app, [...wrangler, '--local', '--persist-to', '/tmp/state'], 'app-backups');
    const file = join(app, 'out', 'object.json');
    bucket.get('latest.json', file);
    assert.equal(statSync(file).mode & 0o777, 0o600);
    bucket.put('k', file, 'application/json');
    assert.equal(bucket.has('k', join(app, 'probe')), true);
    const calls = readFileSync(log, 'utf8');
    assert.match(
      calls,
      new RegExp(`^${app} r2 object get app-backups/latest.json --file ${file} --local --persist-to /tmp/state$`, 'm'),
    );
    assert.match(
      calls,
      /^\S+ r2 object put app-backups\/k --file \S+ --content-type application\/json --local --persist-to \/tmp\/state$/m,
    );
    assert.deepEqual(d1Query(app, [...wrangler, '--config', 'restore.toml'], 'SELECT 1'), [{ n: 2 }]);
    assert.match(readFileSync(log, 'utf8'), /d1 execute DB --json --config restore\.toml --local --command SELECT 1$/m);
    assert.deepEqual(d1Query(app, [...wrangler, '--config', 'restore.toml', '--remote'], 'SELECT 1'), [{ n: 2 }]);
    assert.match(
      readFileSync(log, 'utf8'),
      /d1 execute DB --json --config restore\.toml --remote --command SELECT 1$/m,
    );
    assert.throws(() => d1Query(app, wrangler, 'SELECT 1'), refused(/verify needs --config/));
    assert.throws(() => d1Query(app, [...wrangler, '--config', 'c'], 'odd'), refused(/unexpected result shape/));
    process.env.KIT_FAIL = '1';
    const failing = bucketThrough(app, [...wrangler, '--remote'], 'app-backups');
    assert.throws(() => failing.get('latest.json', file), refused(/^wrangler r2 object get failed: latest\.json$/));
    assert.equal(failing.has('k', join(app, 'probe')), false);
    assert.throws(
      () => d1Query(app, [...wrangler, '--config', 'c', '--remote'], 'SELECT 1'),
      refused(/^wrangler d1 execute failed$/),
    );
    // A failure against a local target prints the end of wrangler's standard error (a local run names no account),
    // so a failed rehearsal or test says why; a remote target's, and a probe whose failure is its answer, print nothing.
    const printed: string[] = [];
    const write = process.stderr.write.bind(process.stderr);
    process.stderr.write = ((chunk: string | Uint8Array) => {
      printed.push(String(chunk));
      return true;
    }) as typeof process.stderr.write;
    try {
      assert.throws(() => failing.get('latest.json', file), refused(/^wrangler r2 object get failed: latest\.json$/));
      const local = bucketThrough(app, [...wrangler, '--local', '--persist-to', '/tmp/state'], 'app-backups');
      assert.equal(local.has('k', join(app, 'probe')), false);
      assert.deepEqual(printed, []);
      assert.throws(() => local.get('latest.json', file), refused(/^wrangler r2 object get failed: latest\.json$/));
    } finally {
      process.stderr.write = write;
    }
    assert.deepEqual(printed, ['wrangler (local) said:\nsecret detail\n']);
  } finally {
    delete process.env.KIT_LOG;
    delete process.env.KIT_FAIL;
    cleanup();
  }
});

test("the end of a failed command's standard error, without terminal colours", () => {
  const escape = String.fromCharCode(27);
  assert.equal(
    stderrTail({ stderr: `${escape}[31m✘ ${escape}[41;97mERROR${escape}[0m no such key\n\n` }),
    '✘ ERROR no such key',
  );
  assert.equal(stderrTail({ stderr: 'x'.repeat(5000) + 'end' }), 'x'.repeat(1997) + 'end');
  assert.equal(stderrTail(new Error('no output')), '');
  assert.equal(stderrTail(null), '');
});

// A D1 app's bucket as a directory beside a wrangler.toml: a stand-in for `wrangler r2 object get <bucket>/<key>
// --file <path>` copies the key from `store/parts` and logs it. Gives the store, the wrangler options and the keys
// fetched so far.
function d1Store(app: string): { store: string; wrangler: string[]; fetched: () => string[] } {
  writeFileSync(
    join(app, 'wrangler.toml'),
    `account_id = "${'a'.repeat(32)}"\n\n[[d1_databases]]\nbinding = "DB"\ndatabase_name = "app-db"\ndatabase_id = "live"\n`,
  );
  const store = join(app, 'store');
  const fake = join(app, 'wrangler.mjs');
  const log = join(app, 'calls.log');
  writeFileSync(
    fake,
    [
      "import { appendFileSync, copyFileSync } from 'node:fs';",
      'const args = process.argv.slice(2);',
      'appendFileSync(process.env.KIT_LOG, `${args[3]}\\n`);',
      "copyFileSync(`${process.env.KIT_STORE}/parts/${args[3].split('/').slice(1).join('/')}`, args[args.indexOf('--file') + 1]);",
    ].join('\n'),
  );
  process.env.KIT_STORE = store;
  process.env.KIT_LOG = log;
  return {
    store,
    wrangler: ['--local', '--wrangler', `${process.execPath} ${fake}`],
    fetched: () => readFileSync(log, 'utf8').split('\n').filter(Boolean),
  };
}

/** What a D1 tool's `read` does, for a manifest whose `app` section holds one-column tables. */
function readApp(directory: string): { section: D1Section } {
  const { app: section } = readManifestFile(directory) as { app: D1Section };
  for (const table of [...section.tables, ...(section.files ? [section.files] : [])])
    familyRows(directory, { ...table, width: 1 });
  return { section };
}

test("a D1 app's download and config commands take its bucket, prefixes and manifest section", async () => {
  const { root, app, cleanup } = scratch();
  try {
    assert.equal(appDirectory(pathToFileURL(join(app, 'tools', 'backup-restore.ts')).href), app);
    const { store, wrangler, fetched } = d1Store(app);
    const entry = part(store, `${PREFIX}t/00001.ndjson.gz`, [[1], [2]]);
    const file = part(store, `${PREFIX}f/00001.ndjson.gz`, [['text']]);
    // Another section's parts (an older layout's, say) are not this app's: download never fetches them.
    const other = { key: `${PREFIX}u/00001.ndjson.gz`, rows: 0, sha256: '' };
    const manifest = (parts: unknown[]) => ({
      format: 'app-v1',
      other: { tables: [{ name: 'u', rows: 0, parts: [other] }] },
      app: { tables: [{ name: 't', rows: 2, parts }], files: { name: 'f', rows: 1, parts: [file] } },
    });
    writeFileSync(join(store, 'parts', 'latest.json'), JSON.stringify({ key: PREFIX }));
    writeFileSync(join(store, 'parts', `${PREFIX}manifest.json`), JSON.stringify(manifest([entry])));
    const commands = d1Commands({ app, bucket: 'app-backups', section: 'app', example: PREFIX, read: readApp });
    assert.deepEqual(Object.keys(commands), ['download', 'config']);
    assert.deepEqual(await commands.download(['--out', root, ...wrangler]), [
      `backup ${PREFIX}`,
      'PASS t rows=2 parts=1',
      'PASS f rows=1 parts=1',
    ]);
    assert.deepEqual(fetched(), [
      'app-backups/latest.json',
      `app-backups/${PREFIX}manifest.json`,
      `app-backups/${PREFIX}t/00001.ndjson.gz`,
      `app-backups/${PREFIX}f/00001.ndjson.gz`,
    ]);
    assert.equal(statSync(join(root, 'parts', entry.key)).mode & 0o777, 0o600);
    await assert.rejects(
      async () => commands.download(['--out', root, '--backup', 'manual/2026-10-28T052300Z', ...wrangler]),
      refused(/not a prefix like backups\/2026-10-28T052300Z\//),
    );
    const outside = { ...entry, key: 'backups/2026-10-29T000000Z/t/00001.ndjson.gz' };
    writeFileSync(join(store, 'parts', `${PREFIX}manifest.json`), JSON.stringify(manifest([outside])));
    await assert.rejects(
      async () => commands.download(['--out', root, ...wrangler]),
      refused(/a part key leaves the backup/),
    );
    await assert.rejects(
      async () => commands.config(['--out', join(root, 'restore.toml')]),
      refused(/^config needs --database-name$/),
    );
    const id = '66666666-7777-8888-9999-aaaaaaaaaaaa';
    const config = ['--out', join(root, 'restore.toml'), '--database-name', 'app-restore', '--database-id', id];
    assert.deepEqual(await commands.config(config), [`wrote ${join(root, 'restore.toml')}`]);
    assert.equal(readFileSync(join(root, 'restore.toml'), 'utf8'), restoreConfig(app, 'app-restore', id));
    assert.equal(statSync(join(root, 'restore.toml')).mode & 0o777, 0o600);
  } finally {
    delete process.env.KIT_STORE;
    delete process.env.KIT_LOG;
    rmSync(root, { recursive: true, force: true });
    cleanup();
  }
});

test("a D1 app's own backup prefixes: download takes a manual/ backup and refuses one outside them", async () => {
  const { root, app, cleanup } = scratch();
  try {
    const { store, wrangler, fetched } = d1Store(app);
    // A tool's pattern (Tasks' daily or manual backups) replaces BACKUP_PREFIX, and its example shows in a refusal.
    const manual = 'manual/2026-10-28T052300Z/';
    const entry = part(store, `${manual}t/00001.ndjson.gz`, [[1]]);
    const manifest = { format: 'app-v1', app: { tables: [{ name: 't', rows: 1, parts: [entry] }] } };
    writeFileSync(join(store, 'parts', `${manual}manifest.json`), JSON.stringify(manifest));
    const commands = d1Commands({
      app,
      bucket: 'app-backups',
      section: 'app',
      pattern: /^(?:backups|manual)\/[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{6}Z\/$/,
      example: 'backups/2026-10-25T100000Z/',
      read: readApp,
    });
    assert.deepEqual(await commands.download(['--out', root, '--backup', 'manual/2026-10-28T052300Z', ...wrangler]), [
      `backup ${manual}`,
      'PASS t rows=1 parts=1',
    ]);
    assert.deepEqual(fetched(), [`app-backups/${manual}manifest.json`, `app-backups/${manual}t/00001.ndjson.gz`]);
    await assert.rejects(
      async () => commands.download(['--out', root, '--backup', 'weekly/2026-10-28T052300Z', ...wrangler]),
      refused(/^the backup is not a prefix like backups\/2026-10-25T100000Z\/$/),
    );
    // The refusal comes before anything is fetched.
    assert.equal(fetched().length, 2);
  } finally {
    delete process.env.KIT_STORE;
    delete process.env.KIT_LOG;
    rmSync(root, { recursive: true, force: true });
    cleanup();
  }
});
