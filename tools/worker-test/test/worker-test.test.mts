// node --test tools/worker-test/test/*.test.mts. The parts that need no workerd: the bundle options and their cache, the
// log capture, the migrations as wrangler applies them, the probe calls, reasons, rejections and the row meter (fake
// esbuild, D1 and Miniflare). The apps' runtime tests run the harnesses against their Workers in workerd.
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import {
  applyMigrations,
  logCapture,
  measuredReads,
  migrationFiles,
  migrationStatements,
  op,
  ownerMutationHeaders,
  probeCaller,
  readAtOnce,
  reasonOf,
  rejection,
  workerBundler,
  type Build,
  type WorkerAnswer,
} from '../worker-test.mts';

function fakeBuild(): { build: Build; calls: Record<string, unknown>[] } {
  const calls: Record<string, unknown>[] = [];
  const build: Build = async (input) => {
    const options = input as Record<string, unknown>;
    calls.push(options);
    return { outputFiles: [{ text: `bundle of ${String((options.entryPoints as string[])[0])}` }] };
  };
  return { build, calls };
}

test('a Worker bundles once per entry with the plain Worker options', async () => {
  const saved = process.env.TEST_SRCDIR;
  delete process.env.TEST_SRCDIR;
  try {
    const { build, calls } = fakeBuild();
    const bundle = workerBundler(build, '/app/worker');
    assert.equal(await bundle(), 'bundle of /app/worker/src/index.ts');
    assert.equal(await bundle(), 'bundle of /app/worker/src/index.ts');
    assert.equal(await bundle('src/other.ts'), 'bundle of /app/worker/src/other.ts');
    assert.equal(calls.length, 2);
    assert.deepEqual(calls[0], {
      entryPoints: ['/app/worker/src/index.ts'],
      bundle: true,
      format: 'esm',
      platform: 'neutral',
      target: 'es2024',
      mainFields: ['module', 'main'],
      conditions: ['workerd', 'worker', 'import'],
      external: ['cloudflare:workers'],
      write: false,
      logLevel: 'silent',
    });
  } finally {
    if (saved !== undefined) process.env.TEST_SRCDIR = saved;
  }
});

test("a Worker's own bundle options replace the defaults, and Bazel's node_modules resolve", async () => {
  const saved = process.env.TEST_SRCDIR;
  process.env.TEST_SRCDIR = '/runfiles';
  try {
    const { build, calls } = fakeBuild();
    const bundle = workerBundler(build, '/app/worker', {
      platform: 'browser',
      mainFields: [],
      conditions: [],
      external: ['cloudflare:*'],
      loader: { '.txt': 'text' },
      preserveSymlinks: true,
    });
    await bundle();
    assert.deepEqual(calls[0], {
      nodePaths: [`${process.cwd()}/node_modules`],
      preserveSymlinks: true,
      entryPoints: ['/app/worker/src/index.ts'],
      bundle: true,
      format: 'esm',
      platform: 'browser',
      target: 'es2024',
      external: ['cloudflare:*'],
      loader: { '.txt': 'text' },
      write: false,
      logLevel: 'silent',
    });
  } finally {
    if (saved === undefined) delete process.env.TEST_SRCDIR;
    else process.env.TEST_SRCDIR = saved;
  }
});

test('an empty bundle fails', async () => {
  const bundle = workerBundler(async () => ({ outputFiles: [] }), '/app/worker');
  await assert.rejects(bundle(), /esbuild produced no output/);
});

test('the log capture keeps every line', () => {
  const { logs, handleStructuredLogs } = logCapture();
  handleStructuredLogs({ level: 'info', message: 'one' });
  handleStructuredLogs({ level: 'debug', message: 'two' });
  assert.deepEqual(logs, ['one', 'two']);
});

test("an owner's mutation carries its Origin and the CSRF header", () => {
  assert.deepEqual(ownerMutationHeaders('http://127.0.0.1'), {
    origin: 'http://127.0.0.1',
    'x-csrf-token': '1',
    'content-type': 'application/json',
  });
});

test('a trigger is one statement, with the statements of its body', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'worker-test-'));
  try {
    const trigger =
      "CREATE TRIGGER a_new AFTER INSERT ON a BEGIN\nSELECT CASE WHEN NEW.id='' THEN RAISE(ABORT,'empty') END;\nUPDATE b SET n=n+1;\nEND";
    await writeFile(join(dir, '0001_init.sql'), `CREATE TABLE a(id TEXT);\n${trigger};\nINSERT INTO b VALUES(0);\n`);
    assert.deepEqual(await migrationStatements(dir), ['CREATE TABLE a(id TEXT)', trigger, 'INSERT INTO b VALUES(0)']);
  } finally {
    await rm(dir, { recursive: true });
  }
});

test('migrations apply in file order without comments and are recorded', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'worker-test-'));
  try {
    await writeFile(join(dir, '0002_more.sql'), 'ALTER TABLE a ADD b TEXT; -- why\nCREATE INDEX a_b ON a(b);\n');
    await writeFile(join(dir, '0001_init.sql'), '-- the first table\nCREATE TABLE a(\n  id TEXT -- key\n);\n');
    await writeFile(join(dir, 'README.md'), 'not a migration');
    assert.deepEqual(await migrationFiles(dir), ['0001_init.sql', '0002_more.sql']);
    assert.deepEqual(await migrationStatements(dir), [
      'CREATE TABLE a(\n  id TEXT \n)',
      'ALTER TABLE a ADD b TEXT',
      'CREATE INDEX a_b ON a(b)',
    ]);
    const ran: string[] = [];
    const db = {
      prepare: (query: string) => ({
        run: async () => ran.push(query),
        bind: (...values: unknown[]) => ({ run: async () => ran.push(`${query} ${JSON.stringify(values)}`) }),
      }),
    };
    await applyMigrations(db, dir);
    assert.match(ran[0] ?? '', /^CREATE TABLE d1_migrations\(/);
    assert.deepEqual(ran.slice(1), [
      'CREATE TABLE a(\n  id TEXT \n)',
      'ALTER TABLE a ADD b TEXT',
      'CREATE INDEX a_b ON a(b)',
      'INSERT INTO d1_migrations(name) VALUES(?) ["0001_init.sql"]',
      'INSERT INTO d1_migrations(name) VALUES(?) ["0002_more.sql"]',
    ]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("a probe call answers ok and throws the probe's error", async () => {
  const sent: { name: string; url: string; body: unknown }[] = [];
  const mf = {
    getWorker: async (name: string) => ({
      fetch: async (url: string, init?: never) => {
        const body = JSON.parse((init as unknown as { body: string }).body) as { op: string };
        sent.push({ name, url, body });
        return Response.json(body.op === 'bad' ? { error: 'no such op' } : { ok: 42 });
      },
    }),
  };
  const call = probeCaller(mf, 'probe');
  assert.equal(await call('good', [1]), 42);
  await assert.rejects(call('bad', []), /^Error: bad: no such op$/);
  assert.deepEqual(sent[0], { name: 'probe', url: 'http://probe/', body: { op: 'good', args: [1] } });
});

test('reasons, request IDs and rejections', async () => {
  assert.match(op(), /^[0-9a-f-]{36}$/);
  assert.notEqual(op(), op());
  assert.equal(reasonOf({ status: { reason: 'LINK_NOT_FOUND' } }), 'LINK_NOT_FOUND');
  assert.equal(reasonOf(new Error('plain')), undefined);
  const status = {
    error: {
      details: [
        { '@type': 'type.googleapis.com/google.rpc.BadRequest' },
        { '@type': 'type.googleapis.com/google.rpc.ErrorInfo', reason: 'STALE_ETAG' },
      ],
    },
  };
  assert.equal(reasonOf(status), 'STALE_ETAG');
  assert.equal(reasonOf(null), undefined);
  const error = new Error('refused');
  assert.equal(await rejection(Promise.reject(error)), error);
  await assert.rejects(rejection(Promise.resolve(1)), /expected a rejection/);
});

test("the row meter counts D1's rows read and written: all, run, first and batches", async () => {
  const result = (rows: number) => ({ meta: { rows_read: rows, rows_written: 1 }, results: [{ id: rows }] });
  const statement = (rows: number) => {
    const self = { rows, bind: () => self, all: async () => result(rows), run: async () => result(rows) };
    return self;
  };
  const binding = {
    prepare: (query: string) => statement(query.length),
    batch: async (statements: { rows: number }[]) => statements.map((one) => result(one.rows)),
  };
  const { db, metrics } = measuredReads(binding);
  const prepared = db.prepare as unknown as (query: string) => {
    bind(...values: unknown[]): {
      all(): Promise<unknown>;
      run(): Promise<unknown>;
      first(column?: string): Promise<unknown>;
    };
  };
  await prepared('SELECT 1').bind(1).all();
  await prepared('UPDATE 1').bind(1).run();
  assert.deepEqual(await prepared('SELECT 22').bind(1).first(), { id: 9 });
  assert.equal(await prepared('SELECT 333').bind(1).first('id'), 10);
  await db.batch([db.prepare('SELECT 12'), db.prepare('SELECT 123')] as never);
  assert.deepEqual(metrics, { statements: 6, rowsRead: 8 + 8 + 9 + 10 + 9 + 10, rowsWritten: 6 });
});

test('an answer is read before it is handed on, with its status, headers and cookies', async () => {
  let read = 0;
  const source = (status: number, body: string | null): Promise<WorkerAnswer> => {
    const response = new Response(body, { status, statusText: 'Synthetic', headers: { 'x-kept': 'yes' } });
    response.headers.append('set-cookie', 'a=1');
    response.headers.append('set-cookie', 'b=2');
    const bytes = response.arrayBuffer.bind(response);
    return Promise.resolve(
      Object.assign(response, {
        arrayBuffer: () => {
          read += 1;
          return bytes();
        },
      }),
    );
  };
  const answer = await readAtOnce(source(409, '{"code":10}'));
  assert.equal(read, 1);
  assert.deepEqual([answer.status, answer.statusText, answer.headers.get('x-kept')], [409, 'Synthetic', 'yes']);
  assert.deepEqual(answer.headers.getSetCookie(), ['a=1', 'b=2']);
  assert.deepEqual(await answer.json(), { code: 10 });
  // A status that allows no body has none to read.
  for (const status of [204, 205, 304]) assert.equal((await readAtOnce(source(status, null))).body, null);
  assert.equal(read, 1);
});
