/**
 * backup_now (src/op-runs.ts over src/backup.ts) on the real SubscriptionStore schema, Durable Object SQLite and KV, and
 * R2 in workerd, through the Ops entrypoint as Home calls it (a real service binding to the `owner` object), with the
 * backup stepped at fixed clocks through test-store.ts: a run from queued to succeeded, idempotent per run_id, beside a
 * daily schedule it leaves alone; the newest manual backup kept apart from the scheduled retention; the refusals of a
 * new object (which still takes a restore), a running and a recent backup, and the daily cap after a failed run; a run
 * that arrives while a scheduled job's first step awaits R2, refused busy and never overwriting that job; no run while
 * a restore is unfinished, the ledger restored with the store; and the restores of the manual backup itself (its own
 * run lost, still counted toward the day) and of a schema version 1 backup (no ledger). Then backup_verify: the newest
 * backup read back part by part from the Alarm's steps, backup_now refused while it runs, the status's result, and a
 * changed part found. Last, ops-v1's guard (src/guard.ts): Home's shed through setGuard, its bound and idempotency, the
 * status's guard and signal, no setGuard while a restore is unfinished, and no shed in a backup or a restore. Synthetic
 * rows only.
 */
import { build } from 'esbuild';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import { OpRunSchema } from '@ziyixi/proto/ops/catalog/v1/op_catalog_pb';
import type * as catalog from '@ziyixi/proto/ops/catalog/v1/op_catalog_wire';
import { GuardStateSchema, OpsStatusSchema } from '@ziyixi/proto/ops/v1/ops_pb';
import type * as wire from '@ziyixi/proto/ops/v1/ops_wire';
import { fromWire } from '@ziyixi/proto/wire-json';
import { afterEach, expect, it } from 'vitest';
import { CONTINUE_MS, ERROR_RETRY_MS, KEEP, LATEST, MANIFEST, nextRun, type BackupState } from '../../src/backup.ts';
import type { RestoreState } from '../../src/restore.ts';

const DAY = 86_400_000;
const runtimes: Miniflare[] = [];
afterEach(async () => {
  await Promise.all(runtimes.splice(0).map((runtime) => runtime.dispose()));
});

type Answer = { ok: unknown } | { error: string };
type Step = { state: BackupState | null; due: number; at: number };
type Dump = Record<string, unknown[]>;

async function start() {
  const bundle = await build({
    ...(process.env.TEST_SRCDIR ? { nodePaths: [`${process.cwd()}/node_modules`] } : {}),
    entryPoints: ['test/runtime/test-store.ts'],
    bundle: true,
    format: 'esm',
    platform: 'browser',
    conditions: ['workerd', 'worker', 'browser'],
    target: 'es2024',
    external: ['cloudflare:workers', 'node:*'],
    loader: { '.md': 'text' },
    write: false,
    logLevel: 'silent',
  });
  const output = bundle.outputFiles[0];
  if (!output) throw new Error('Missing the test store bundle');
  const unavailable = () => new Response(null, { status: 503 });
  const runtime = new Miniflare(
    convertV4MiniflareOptions({
      workers: [
        {
          name: 'personal-mcp',
          script: output.text,
          modules: true,
          compatibilityDate: '2026-09-08',
          compatibilityFlags: ['nodejs_compat'],
          durableObjects: { SUBSCRIPTIONS: { className: 'TestStore', useSQLite: true } },
          r2Buckets: { BACKUPS: 'personal-mcp-backups' },
          serviceBindings: {
            TASKS: unavailable,
            TODOFY_MAIL: unavailable,
            RECALL: unavailable,
            WATCH: unavailable,
            HOME: unavailable,
          },
          bindings: {
            PUBLIC_HOST: 'mcp.example.org',
            ACCESS_ISSUER: 'https://test.cloudflareaccess.com',
            ACCESS_AUDIENCE: 'test',
            ACCESS_OWNER: 'owner@example.org',
            CALLBACK_HOSTS: 'receiver.example.org',
          },
        },
        {
          // Home's side of the binding: the method and its arguments in, the answer or the rejection's message out.
          name: 'ops-probe',
          modules: true,
          compatibilityDate: '2026-09-08',
          script: `export default { async fetch(request, env) {
      const { method, args } = await request.json();
      try { return Response.json({ ok: await env.OPS[method](...args) }); }
      catch (error) { return Response.json({ error: error instanceof Error ? error.message : String(error) }); }
    } };`,
          serviceBindings: { OPS: { name: 'personal-mcp', entrypoint: 'Ops' } },
        },
      ],
    }),
  );
  runtimes.push(runtime);
  await runtime.ready;
  const bucket = (await runtime.getR2Bucket('BACKUPS')) as unknown as R2Bucket;
  async function call<T>(object: string, method: string, ...args: unknown[]): Promise<T> {
    const response = await runtime.dispatchFetch(`https://store.internal/${object}`, {
      method: 'POST',
      body: JSON.stringify({ method, args }),
    });
    const reply = (await response.json()) as { result: T; error?: string };
    expect(reply.error, `${object}.${method}`).toBeUndefined();
    return reply.result;
  }
  const probe = await runtime.getWorker('ops-probe');
  async function ops(method: string, ...args: unknown[]): Promise<Answer> {
    const response = await probe.fetch('https://ops.internal/', {
      method: 'POST',
      body: JSON.stringify({ method, args }),
    });
    return (await response.json()) as Answer;
  }
  /** A run as Home reads it: strictly, with the contract's rules. */
  async function run(method: 'runOp' | 'getOpRun', arg: unknown): Promise<catalog.OpRun> {
    const answer = await ops(method, arg);
    if (!('ok' in answer)) throw new Error(`${method} rejected: ${answer.error}`);
    fromWire(OpRunSchema, answer.ok as never, { strict: true });
    return answer.ok as catalog.OpRun;
  }
  async function status(): Promise<wire.OpsStatus> {
    const answer = await ops('status');
    if (!('ok' in answer)) throw new Error(`status rejected: ${answer.error}`);
    fromWire(OpsStatusSchema, answer.ok as never, { strict: true });
    return answer.ok as wire.OpsStatus;
  }
  /** Steps the current job from `at` to its end, each step when the previous one said. */
  async function job(object: string, at: number): Promise<Step[]> {
    const steps: Step[] = [];
    for (let index = 0; index < 20; index++) {
      const step = { ...(await call<Step>(object, 'backupStep', at)), at };
      steps.push(step);
      if (!step.state?.job) return steps;
      at = step.due;
    }
    throw new Error('The job did not end');
  }
  return { bucket, call, ops, run, status, job };
}

const today = () => new Date().toISOString().slice(0, 10);
const input = (suffix: string, extra: Record<string, unknown> = {}) => ({
  run_id: `op-${today()}-${suffix}`,
  op: 'backup_now',
  target: null,
  until: null,
  reason: 'backup_stale',
  via: 'agent',
  ...extra,
});
const prefixes = async (bucket: R2Bucket) =>
  (await bucket.list({ prefix: 'backups/', delimiter: '/' })).delimitedPrefixes;
async function json<T>(bucket: R2Bucket, key: string): Promise<T> {
  const object = await bucket.get(key);
  if (!object) throw new Error(`Missing ${key}`);
  return await object.json<T>();
}

type Runtime = Awaited<ReturnType<typeof start>>;

/** The manual backup's manifest and latest.json, its run's end with the backup's counters, and the status after. */
async function expectManualBackup(rt: Runtime, id: string, prefix: string, doneAt: number): Promise<void> {
  const manifest = await json<{
    trigger: string;
    tables: { name: string; rows: number; parts: { bytes: number }[] }[];
    kv: { rows: number; parts: { bytes: number }[] };
  }>(rt.bucket, `${prefix}${MANIFEST}`);
  expect(manifest.trigger).toBe('manual');
  expect((await rt.bucket.head(`${prefix}${MANIFEST}`))?.customMetadata).toEqual({ trigger: 'manual' });
  expect(await json(rt.bucket, LATEST)).toEqual({ key: prefix });
  const parts = [...manifest.tables.flatMap((table) => table.parts), ...manifest.kv.parts];
  const ended = await rt.run('getOpRun', id);
  expect(ended).toMatchObject({
    state: 'succeeded',
    code: null,
    finished_at: new Date(doneAt).toISOString(),
    counters: {
      rows: manifest.tables.reduce((sum, table) => sum + table.rows, 0) + manifest.kv.rows,
      parts: parts.length,
      bytes: parts.reduce((sum, part) => sum + part.bytes, 0),
    },
  });
  // The backup holds the ledger as the first step read it: its own run, still queued, and three refusals.
  expect(manifest.tables.find((table) => table.name === 'op_runs')?.rows).toBe(4);
  expect(await rt.status()).toMatchObject({
    health: 'degraded',
    last_backup_at: new Date(doneAt).toISOString(),
  });
}

/** The scheduled job that fell due during a manual one: it starts at the next step, and every earlier backup stays. */
async function expectScheduledAfter(
  rt: Runtime,
  from: number,
  earlier: readonly (string | undefined)[],
): Promise<void> {
  const after = await rt.job('owner', from);
  expect(after[0]?.state?.job).not.toHaveProperty('manual');
  expect(after.at(-1)?.state).toMatchObject({
    status: 'ok',
    job: null,
    next_run: nextRun(after.at(-1)?.at ?? 0, true),
  });
  expect(await prefixes(rt.bucket)).toEqual([...earlier, after.at(-1)?.state?.last_key]);
}

it('runs backup_now from queued to succeeded through Ops, idempotent per run_id, and leaves the daily schedule alone', async () => {
  const rt = await start();
  expect(await rt.status()).toMatchObject({ app: 'personal-mcp', capabilities: ['guard', 'op_catalog'] });
  // A new object has nothing to back up; the refusal is no data, so the object still takes a restore.
  expect(await rt.run('runOp', input('00000001'))).toMatchObject({ state: 'refused', code: 'store_empty' });
  expect(await rt.call('owner', 'beginRestore', 'backups/2020-01-01T000000Z/', Date.now())).toMatchObject({
    status: 404,
    error: 'backup_not_found',
  });

  // A scheduled backup two days ago: its next slot has passed, and it is not recent.
  await rt.call('owner', 'seed', 300, 200);
  const scheduled = (await rt.job('owner', nextRun(Date.now() - 3 * DAY))).at(-1)?.state;
  const nextScheduled = scheduled?.next_run ?? 0;
  expect(nextScheduled).toBeLessThan(Date.now());

  const id = `op-${today()}-00000002`;
  const queued = await rt.run('runOp', input('00000002'));
  expect(queued).toMatchObject({
    run_id: id,
    op: 'backup_now',
    state: 'queued',
    code: null,
    finished_at: null,
    counters: {},
  });
  expect(await rt.run('runOp', input('00000002'))).toEqual(queued);
  expect(await rt.run('runOp', input('00000002', { via: 'owner_home' }))).toMatchObject({
    state: 'refused',
    code: 'run_id_reused',
  });
  expect(await rt.run('runOp', input('00000003', { target: 'synthetic' }))).toMatchObject({
    state: 'refused',
    code: 'invalid_argument',
  });
  expect(await rt.run('runOp', input('00000004'))).toMatchObject({ state: 'refused', code: 'daily_cap' });
  expect(await rt.ops('runOp', { ...input('00000005'), via: 'someone' })).toEqual({ error: 'invalid_input' });
  expect(await rt.ops('getOpRun', `op-${today()}-99999999`)).toEqual({ error: 'not_found' });
  expect(await rt.ops('getOpRun', 'Not a run')).toEqual({ error: 'invalid_input' });
  expect(await rt.run('getOpRun', id)).toEqual(queued);

  // The job: the first step plans and reads, then the run is running until the step that stores its end.
  const first = { ...(await rt.call<Step>('owner', 'backupStep', Date.now())), at: Date.now() };
  expect(first.state?.job).toMatchObject({ manual: id });
  expect(await rt.run('getOpRun', id)).toMatchObject({ state: 'running' });
  const steps = [first, ...(await rt.job('owner', first.due))];
  const done = steps.at(-1);
  const prefix = first.state?.job?.prefix ?? '';
  expect(done?.state).toMatchObject({
    status: 'ok',
    last_backup_at: done?.at,
    last_key: prefix,
    failed_jobs: 0,
    job: null,
    next_run: nextScheduled,
  });
  await expectManualBackup(rt, id, prefix, done?.at ?? 0);
  // The scheduled job that fell due while it ran starts at the next step and keeps both backups.
  await expectScheduledAfter(rt, (done?.at ?? 0) + CONTINUE_MS, [scheduled?.last_key, prefix]);
}, 120_000);

it('keeps only the newest manual backup, beside the scheduled ones it never counts against', async () => {
  const rt = await start();
  const old = Array.from(
    { length: KEEP },
    (_, index) => `backups/2020-01-${String(index + 1).padStart(2, '0')}T052300Z/`,
  );
  for (const prefix of old) {
    await rt.bucket.put(`${prefix}${MANIFEST}`, '{}');
    await rt.bucket.put(`${prefix}tables/work/00001.ndjson.gz`, 'x');
  }
  const manual = ['backups/2020-02-01T120000Z/', 'backups/2020-02-02T120000Z/'];
  for (const prefix of manual)
    await rt.bucket.put(`${prefix}${MANIFEST}`, '{}', { customMetadata: { trigger: 'manual' } });
  const incomplete = 'backups/2020-02-03T120000Z/';
  await rt.bucket.put(`${incomplete}tables/work/00001.ndjson.gz`, 'x');
  await rt.call('owner', 'seed', 5, 5);
  await rt.run('runOp', input('00000010'));
  await rt.call('owner', 'r2Calls');
  const current = (await rt.job('owner', Date.now())).at(-1)?.state?.last_key ?? '';
  // The first step's nine parts (not the push path's two tables), the manifest and latest.json, then one listing and
  // one delete.
  expect(await rt.call('owner', 'r2Calls')).toBe(9 + 2 + 2);
  expect(await prefixes(rt.bucket)).toEqual([...old, current]);

  // The store had no backup state: its first scheduled job was due at once and still is. It keeps the newest manual
  // backup and KEEP scheduled ones, its own included.
  const scheduled = (await rt.job('owner', Date.now() + 2000)).at(-1)?.state?.last_key ?? '';
  expect(await prefixes(rt.bucket)).toEqual([...old.slice(-(KEEP - 1)), current, scheduled]);
}, 60_000);

it('refuses while a job runs and after a recent backup, and a failed run counts toward the day', async () => {
  const rt = await start();
  await rt.call('owner', 'seed', 5, 5);
  const now = Date.now();
  const first = await rt.call<Step>('owner', 'backupStep', now);
  expect(first.state?.job).not.toBeNull();
  expect(await rt.run('runOp', input('00000020'))).toMatchObject({ state: 'refused', code: 'busy' });
  await rt.job('owner', first.due);
  expect(await rt.run('runOp', input('00000021'))).toMatchObject({ state: 'refused', code: 'recent_backup' });

  const other = await start();
  await other.call('owner', 'seed', 5, 5);
  await other.call('owner', 'fail', { put: 100 });
  const id = `op-${today()}-00000022`;
  expect(await other.run('runOp', input('00000022'))).toMatchObject({ state: 'queued' });
  let step: Step | undefined;
  for (let index = 0, at = Date.now(); index < 3; index++, at += ERROR_RETRY_MS)
    step = { ...(await other.call<Step>('owner', 'backupStep', at)), at };
  // A failed manual job fails its run and shows backup_failed, and leaves the schedule (due at once, no failed job).
  expect(step?.state).toMatchObject({
    status: 'failed',
    error_code: 'storage_error',
    failed_jobs: 0,
    next_run: 0,
    job: null,
  });
  expect(await other.run('getOpRun', id)).toMatchObject({ state: 'failed', code: 'storage_error', counters: {} });
  expect((await other.status()).signals.map((signal) => signal.code)).toContain('backup_failed');
  await other.call('owner', 'fail', {});
  expect(await other.run('runOp', input('00000023'))).toMatchObject({ state: 'refused', code: 'daily_cap' });
}, 60_000);

it('refuses a backup_now that arrives while a scheduled job awaits R2, and never overwrites that job', async () => {
  const rt = await start();
  await rt.call('owner', 'seed', 5, 5);
  const id = `op-${today()}-00000024`;
  // The store has no backup state, so its scheduled job starts at once; the run arrives at the step's first put.
  const step = await rt.call<{ run: catalog.OpRun; state: BackupState | null; due: number }>(
    'owner',
    'backupStepRacing',
    Date.now(),
    input('00000024'),
  );
  expect(step.run).toMatchObject({ run_id: id, state: 'refused', code: 'busy' });
  expect(step.state?.job).toBeTruthy();
  expect(step.state?.job).not.toHaveProperty('manual');
  expect((await rt.job('owner', step.due)).at(-1)?.state).toMatchObject({ status: 'ok', job: null });
  expect(await rt.run('getOpRun', id)).toMatchObject({ state: 'refused', code: 'busy' });
}, 60_000);

it('answers no run while a restore is unfinished, and restores the ledger with the store', async () => {
  const rt = await start();
  // The source: a manual backup that ended, then a scheduled one that holds its run.
  await rt.call('source', 'seed', 5, 5);
  const id = `op-${today()}-00000030`;
  expect(await rt.call('source', 'runOp', input('00000030'))).toMatchObject({ state: 'queued' });
  await rt.job('source', Date.now());
  const ended = await rt.call<catalog.OpRun>('source', 'getOpRun', id);
  expect(ended).toMatchObject({ state: 'succeeded' });
  const backup = (await rt.job('source', Date.now() + 2000)).at(-1)?.state?.last_key ?? '';
  const source = await rt.call<Dump>('source', 'dump');

  // The new object: a refusal first, which is no data.
  expect(await rt.run('runOp', input('00000031'))).toMatchObject({ state: 'refused', code: 'store_empty' });
  expect(await rt.call('owner', 'beginRestore', backup, Date.now())).toMatchObject({ status: 202 });
  expect(await rt.call('owner', 'exec', 'SELECT count(*) AS n FROM op_runs')).toEqual([{ n: 0 }]);
  expect(await rt.ops('runOp', input('00000032'))).toEqual({ error: 'unavailable' });
  expect(await rt.ops('getOpRun', id)).toEqual({ error: 'unavailable' });
  expect(await rt.call('owner', 'exec', 'SELECT count(*) AS n FROM op_runs')).toEqual([{ n: 0 }]);
  expect(await rt.status()).toMatchObject({ health: 'down', modes: { maintenance: true } });

  let restored: RestoreState | null = null;
  for (let index = 0; index < 20 && restored?.phase !== 'done'; index++) {
    restored = (await rt.call<{ state: RestoreState | null }>('owner', 'restoreStep', Date.now())).state;
  }
  expect(restored?.verification?.find((item) => item.name === 'op_runs')).toEqual({
    name: 'op_runs',
    expected: 1,
    restored: 1,
    ok: true,
  });
  expect((await rt.call<Dump>('owner', 'dump')).op_runs).toEqual(source.op_runs);
  expect(await rt.run('getOpRun', id)).toEqual(ended);
}, 60_000);

it('restores the manual backup itself with its own run lost, and a schema version 1 backup without the ledger', async () => {
  const rt = await start();
  const restore = async (object: string, backup: string) => {
    expect(await rt.call(object, 'beginRestore', backup, Date.now())).toMatchObject({ status: 202 });
    let state: RestoreState | null = null;
    for (let index = 0; index < 20 && state?.phase !== 'done'; index++)
      state = (await rt.call<{ state: RestoreState | null }>(object, 'restoreStep', Date.now())).state;
    expect(state?.phase).toBe('done');
    expect(state?.verification?.every((item) => item.ok)).toBe(true);
    return state;
  };
  await rt.call('source', 'seed', 5, 5);
  const id = `op-${today()}-00000040`;
  expect(await rt.call('source', 'runOp', input('00000040'))).toMatchObject({ state: 'queued' });
  const manual = (await rt.job('source', Date.now())).at(-1)?.state?.last_key ?? '';

  // The manual backup holds its own run, still queued: restored, the run reads run_lost and still counts toward the day.
  expect(await rt.run('runOp', input('00000041'))).toMatchObject({ state: 'refused', code: 'store_empty' });
  await restore('owner', manual);
  expect(await rt.run('getOpRun', id)).toMatchObject({ state: 'failed', code: 'run_lost' });
  expect(await rt.run('runOp', input('00000042'))).toMatchObject({ state: 'refused', code: 'daily_cap' });

  // A schema version 1 backup (the release before op_runs: no ledger, no trigger) restores into a store holding a
  // refusal, which the restore deletes; the ledger stays empty.
  const scheduled = (await rt.job('source', Date.now() + 2000)).at(-1)?.state?.last_key ?? '';
  const manifest = await json<{ tables: { name: string }[] }>(rt.bucket, `${scheduled}${MANIFEST}`);
  await rt.bucket.put(
    `${scheduled}${MANIFEST}`,
    JSON.stringify({
      ...manifest,
      schema_version: 1,
      trigger: undefined,
      tables: manifest.tables.filter((table) => table.name !== 'op_runs'),
    }),
  );
  expect(await rt.call('legacy', 'runOp', input('00000043'))).toMatchObject({ state: 'refused', code: 'store_empty' });
  const legacy = await restore('legacy', scheduled);
  expect(legacy?.verification?.map((item) => item.name)).not.toContain('op_runs');
  expect(await rt.call('legacy', 'exec', 'SELECT count(*) AS n FROM op_runs')).toEqual([{ n: 0 }]);
}, 60_000);

/** Steps the store (a backup step, then a verification's) until the run `id` ended: the run. */
async function verified(rt: Awaited<ReturnType<typeof start>>, id: string): Promise<catalog.OpRun> {
  for (let index = 0, at = Date.now(); index < 40; index++, at += CONTINUE_MS) {
    await rt.call('owner', 'backupStep', at);
    const run = await rt.run('getOpRun', id);
    if (run.state !== 'queued' && run.state !== 'running') return run;
  }
  throw new Error('The verification did not end');
}
const verify = (suffix: string) => ({ ...input(suffix), op: 'backup_verify', reason: 'owner_question' });

it('verifies the newest backup through Ops, part by part from the Alarm, and the status reports it', async () => {
  const rt = await start();
  expect(await rt.run('runOp', verify('0000a001'))).toMatchObject({ state: 'refused', code: 'backup_missing' });
  await rt.call('owner', 'seed', 300, 200);
  await rt.job('owner', Date.now());
  const id = `op-${today()}-0000a002`;
  expect(await rt.run('runOp', verify('0000a002'))).toMatchObject({ run_id: id, op: 'backup_verify', state: 'queued' });
  // A manual backup waits for it: its cleanup could delete what the run checks.
  expect(await rt.run('runOp', input('0000a003'))).toMatchObject({ state: 'refused', code: 'busy' });
  const done = await verified(rt, id);
  const latest = await json<{ key: string }>(rt.bucket, LATEST);
  const manifest = await json<{ tables: { rows: number; parts: unknown[] }[]; kv: { rows: number; parts: unknown[] } }>(
    rt.bucket,
    `${latest.key}${MANIFEST}`,
  );
  const families = [...manifest.tables, manifest.kv];
  expect(done).toMatchObject({
    state: 'succeeded',
    code: null,
    counters: {
      parts: families.reduce((sum, family) => sum + family.parts.length, 0),
      rows: families.reduce((sum, family) => sum + family.rows, 0),
      failed_parts: 0,
    },
  });
  const status = await rt.status();
  expect(status.counters).toMatchObject({
    backup_verify_ok: 1,
    backup_verify_at_ms: Date.parse(done.finished_at ?? ''),
    backup_verify_backup_at_ms: Date.parse(status.last_backup_at ?? ''),
  });
  expect(status.signals.map((signal) => signal.code)).not.toContain('backup_verify_failed');
  expect(await rt.run('runOp', verify('0000a004'))).toMatchObject({ state: 'refused', code: 'daily_cap' });
}, 60_000);

it('fails a verification that finds a changed part, and reports the problem by its code', async () => {
  const rt = await start();
  await rt.call('owner', 'seed', 300, 200);
  await rt.job('owner', Date.now());
  const latest = await json<{ key: string }>(rt.bucket, LATEST);
  const part = (await rt.bucket.list({ prefix: `${latest.key}tables/` })).objects[0]?.key ?? '';
  await rt.bucket.put(part, 'not the part the manifest names');
  const id = `op-${today()}-0000b001`;
  await rt.run('runOp', verify('0000b001'));
  expect(await verified(rt, id)).toMatchObject({
    state: 'failed',
    code: 'sha256_mismatch',
    counters: { failed_parts: 1 },
  });
  const status = await rt.status();
  expect(status.counters.backup_verify_ok).toBe(0);
  expect(status.signals).toContainEqual({
    code: 'backup_verify_failed',
    severity: 'warning',
    metrics: { sha256_mismatch: 1 },
  });
}, 60_000);

it("keeps Home's shed through setGuard within ops-v1's bound, reports it, and leaves it out of every backup and restore", async () => {
  const rt = await start();
  const now = Date.now();
  const until = new Date(Math.floor(now / 1000) * 1000 + 9 * 3_600_000).toISOString().replace('.000Z', 'Z');
  const shed = { level: 'shed', reason: 'do_requests_high', until };
  // The source object: a store with data and Home's shed, then its daily backup.
  await rt.call('source', 'seed', 5, 5);
  await rt.call('source', 'setGuard', { level: 'shed', reason: 'do_requests_high', until: Date.parse(until) });
  const backup = (await rt.job('source', now)).at(-1)?.state?.last_key ?? '';
  const manifest = await json<{ excluded: { kv: string[] }; kv: { rows: number } }>(rt.bucket, `${backup}${MANIFEST}`);
  expect(manifest.excluded.kv).toContain('guard');
  expect((await rt.call<{ guard: unknown }>('source', 'status')).guard).toMatchObject({ reason: 'do_requests_high' });

  // The served object is new: a restore of that backup holds every write, setGuard too.
  expect(await rt.call('owner', 'beginRestore', backup, now)).toMatchObject({ status: 202 });
  expect(await rt.ops('setGuard', shed)).toEqual({ error: 'unavailable' });
  let restored: RestoreState | null = null;
  for (let index = 0; index < 20 && restored?.phase !== 'done'; index++) {
    restored = (await rt.call<{ state: RestoreState | null }>('owner', 'restoreStep', Date.now())).state;
  }
  expect(restored?.verification?.every((item) => item.ok)).toBe(true);
  // The restore brought the source's data and none of its shed.
  expect((await rt.call<{ guard: unknown }>('owner', 'status')).guard).toBeNull();
  expect(await rt.status()).toMatchObject({
    capabilities: ['guard', 'op_catalog'],
    guard: { level: 'normal', deferred: [] },
  });

  // Home's shed: accepted within 36 hours of the app's clock, the same one kept with its set_at.
  const answer = await rt.ops('setGuard', shed);
  if (!('ok' in answer)) throw new Error(`setGuard rejected: ${answer.error}`);
  fromWire(GuardStateSchema, answer.ok as never, { strict: true });
  expect(answer.ok).toMatchObject({
    level: 'shed',
    reason: 'do_requests_high',
    until,
    deferred: ['source_checks', 'work_watch_checks'],
  });
  expect(await rt.ops('setGuard', shed)).toEqual(answer);
  const later = new Date(Date.parse(until) + 28 * 3_600_000).toISOString();
  for (const bad of [
    { ...shed, until: later },
    { ...shed, until: new Date(now - 60_000).toISOString() },
    { ...shed, reason: 'Free text' },
    { level: 'normal', reason: 'owner_clear', until },
  ])
    expect(await rt.ops('setGuard', bad), JSON.stringify(bad)).toEqual({ error: 'invalid_input' });
  const status = await rt.status();
  expect(status.guard).toEqual(answer.ok);
  expect(status.signals.find((signal) => signal.code === 'guard_shed')).toMatchObject({ severity: 'info' });

  // Normal ends it at once.
  expect(await rt.ops('setGuard', { level: 'normal', reason: 'owner_clear', until: null })).toEqual({
    ok: { level: 'normal', reason: null, until: null, set_at: null, deferred: [] },
  });
  expect((await rt.status()).signals.map((signal) => signal.code)).not.toContain('guard_shed');
}, 60_000);
