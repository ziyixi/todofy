/**
 * The second copy (src/second-copy.ts over @ziyixi/backup-copy) on the real SubscriptionStore, Durable Object KV and R2
 * in workerd, through a real service binding with Personal MCP's props into a fake BackupObjects entrypoint, stepped at
 * fixed clocks through test-store.ts: the newest backup's parts in order and its manifest last, byte for byte and at
 * most OBJECTS_PER_STEP a step; an object above one content-hash block streamed from R2 into its create, read twice;
 * a create whose answer was lost found again by its metadata; an existing key taken as copied and a different one
 * refused; nothing copied while a backup job runs, nor while a restore is unfinished (the store's own Alarm); the Ops
 * view; and nothing at all, no state and no signal, without the binding. Synthetic rows only.
 */
import { createHash } from 'node:crypto';
import { build } from 'esbuild';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import { CONTINUE_MS as COPY_CONTINUE_MS, OBJECTS_PER_STEP, RETRY_MS, type CopyState } from '@ziyixi/backup-copy';
import { FAKE_BACKUP_OBJECTS_SCRIPT, type FakeState } from '@ziyixi/backup-copy/testing';
import { OpsStatusSchema } from '@ziyixi/proto/ops/v1/ops_pb';
import type * as wire from '@ziyixi/proto/ops/v1/ops_wire';
import { fromWire } from '@ziyixi/proto/wire-json';
import { afterEach, expect, it } from 'vitest';
import { MANIFEST, nextRun, type BackupState } from '../../src/backup.ts';
import { manifestParts } from '../../src/backup-verify.ts';

const DAY = 86_400_000;
const SLOT = nextRun(Date.now() - DAY);
/** An object of more than one 4 MiB content-hash block, and less than BackupObjects' 32 MiB. */
const BIG = 6 << 20;
const PROPS = { app: 'personal-mcp', namespace: 'personal-mcp-copies' };
const runtimes: Miniflare[] = [];
afterEach(async () => {
  await Promise.all(runtimes.splice(0).map((runtime) => runtime.dispose()));
});

type Step = { state: BackupState | null; due: number };

async function start(copies = true) {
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
          compatibilityDate: '2026-12-16',
          compatibilityFlags: ['nodejs_compat'],
          durableObjects: { SUBSCRIPTIONS: { className: 'TestStore', useSQLite: true } },
          r2Buckets: { BACKUPS: 'personal-mcp-backups' },
          serviceBindings: {
            TASKS: unavailable,
            TODOFY_MAIL: unavailable,
            RECALL: unavailable,
            WATCH: unavailable,
            HOME: unavailable,
            ...(copies ? { BACKUP_COPIES: { name: 'storage', entrypoint: 'BackupObjects', props: PROPS } } : {}),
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
          name: 'ops-probe',
          modules: true,
          compatibilityDate: '2026-12-16',
          script: `export default { async fetch(request, env) {
      try { return Response.json({ ok: await env.OPS.status() }); }
      catch (error) { return Response.json({ error: error instanceof Error ? error.message : String(error) }); }
    } };`,
          serviceBindings: { OPS: { name: 'personal-mcp', entrypoint: 'Ops' } },
        },
        {
          // Storage's BackupObjects, faked: create-only, its length and content hash checked, every call recorded.
          name: 'storage',
          modules: true,
          compatibilityDate: '2026-12-16',
          script: FAKE_BACKUP_OBJECTS_SCRIPT,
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
  const storage = await runtime.getWorker('storage');
  const fake = {
    state: async () => (await (await storage.fetch('https://storage.internal/state')).json()) as FakeState,
    object: async (key: string) =>
      new Uint8Array(
        await (await storage.fetch(`https://storage.internal/object?key=${encodeURIComponent(key)}`)).arrayBuffer(),
      ),
    fault: async (fault: unknown) => {
      await storage.fetch('https://storage.internal/fault', { method: 'POST', body: JSON.stringify(fault) });
    },
    preload: async (key: string, bytes: Uint8Array) => {
      await storage.fetch(`https://storage.internal/preload?key=${encodeURIComponent(key)}`, {
        method: 'POST',
        body: bytes,
      });
    },
  };
  const probe = await runtime.getWorker('ops-probe');
  async function status(): Promise<wire.OpsStatus> {
    const answer = (await (await probe.fetch('https://ops.internal/')).json()) as { ok?: unknown; error?: string };
    if (answer.error !== undefined) throw new Error(`status rejected: ${answer.error}`);
    fromWire(OpsStatusSchema, answer.ok as never, { strict: true });
    return answer.ok as wire.OpsStatus;
  }
  return { bucket, call, fake, status };
}
type Runtime = Awaited<ReturnType<typeof start>>;

/** Runs the backup job from `at` to its end; answers when its last step ran. */
async function backup(rt: Runtime, at: number): Promise<number> {
  for (let index = 0; index < 30; index++) {
    const step = await rt.call<Step>('owner', 'backupStep', at);
    if (!step.state?.job) return at;
    at = step.due;
  }
  throw new Error('The job did not end');
}
const copyState = (rt: Runtime) => rt.call<CopyState | null>('owner', 'secondCopy');

/** test-store.ts bigBytes: the same `size` synthetic bytes. */
function bigBytes(size: number): Uint8Array {
  const bytes = new Uint8Array(size);
  let value = 1;
  for (let index = 0; index < size; index++) {
    value = (Math.imul(value, 1103515245) + 12345) >>> 0;
    bytes[index] = value >>> 24;
  }
  return bytes;
}
/** Dropbox's content hash, by Node: the SHA-256 of each 4 MiB block's SHA-256. */
function dropboxHash(bytes: Uint8Array): string {
  const hash = createHash('sha256');
  for (let at = 0; at < bytes.byteLength; at += 4 << 20)
    hash.update(
      createHash('sha256')
        .update(bytes.subarray(at, at + (4 << 20)))
        .digest(),
    );
  return hash.digest('hex');
}
const creates = async (rt: Runtime) => (await rt.fake.state()).calls.filter((call) => call.method === 'create');

/** Steps the copy from its job's next step to its end; answers how many objects each step created, and the end time. */
async function copy(rt: Runtime): Promise<{ perStep: number[]; at: number }> {
  const perStep: number[] = [];
  let at = 0;
  for (let index = 0; index < 30; index++) {
    const job = (await copyState(rt))?.job;
    if (!job) return { perStep, at };
    at = job.next_at;
    const before = (await creates(rt)).length;
    await rt.call<Step>('owner', 'backupStep', at);
    perStep.push((await creates(rt)).length - before);
  }
  throw new Error('The copy did not end');
}

it("copies the newest backup's parts in order and its manifest last, byte for byte, a bounded number a step", async () => {
  const rt = await start();
  // work_entries big enough for a backup of three steps, so more parts than one copy step takes.
  await rt.call('owner', 'seed', 2400, 10_000);
  const done = await backup(rt, SLOT);
  const backupState = (await rt.call<Step>('owner', 'backupStep', done)).state;
  const prefix = backupState?.last_key ?? '';
  // The step that finished the backup started the copy's job; its first step comes a second later.
  expect(await copyState(rt)).toMatchObject({
    since: SLOT,
    copied: null,
    job: { prefix, next_at: done + COPY_CONTINUE_MS, offset: 0 },
  });
  expect(await creates(rt)).toEqual([]);

  const { perStep, at } = await copy(rt);
  const manifestObject = await rt.bucket.get(`${prefix}${MANIFEST}`);
  const parts = manifestParts((await manifestObject?.text()) ?? '', prefix);
  if (typeof parts === 'string') throw new Error(parts);
  const expected = [...parts.map((part) => part.key), `${prefix}${MANIFEST}`];
  expect(expected.length).toBeGreaterThan(OBJECTS_PER_STEP);
  expect(perStep.length).toBe(Math.ceil(expected.length / OBJECTS_PER_STEP));
  expect(Math.max(...perStep)).toBeLessThanOrEqual(OBJECTS_PER_STEP);
  const calls = await creates(rt);
  expect(calls.map((call) => call.key)).toEqual(expected);
  expect(new Set(calls.map((call) => JSON.stringify(call.props)))).toEqual(new Set([JSON.stringify(PROPS)]));
  for (const key of expected) {
    const stored = new Uint8Array((await (await rt.bucket.get(key))?.arrayBuffer()) ?? new ArrayBuffer(0));
    expect(await rt.fake.object(key), key).toEqual(stored);
  }
  // Nothing else was copied: not latest.json, nothing outside the backup.
  expect((await rt.fake.state()).objects.map((object) => object.key).sort()).toEqual([...expected].sort());

  // The status and Ops report the copy.
  expect(await copyState(rt)).toMatchObject({
    job: null,
    failed: null,
    copied: { prefix, backup_at: backupState?.last_backup_at, copied_at: at },
  });
  const store = await rt.call<{ second_copy: unknown }>('owner', 'status');
  expect(store.second_copy).toEqual({
    status: 'ok',
    copied_at: at,
    backup_at: backupState?.last_backup_at,
    code: null,
    since: SLOT,
  });
  const ops = await rt.status();
  expect(ops.counters).toMatchObject({ second_copy_at_ms: at, second_copy_backup_at_ms: backupState?.last_backup_at });
  expect(ops.signals.map((signal) => signal.code).filter((code) => code.startsWith('second_copy'))).toEqual([]);
}, 120_000);

it('streams an object above one content-hash block from R2 into its create, read twice and never whole', async () => {
  const rt = await start();
  await rt.call('owner', 'seed', 30, 20);
  const done = await backup(rt, SLOT);
  const prefix = (await rt.call<Step>('owner', 'backupStep', done)).state?.last_key ?? '';
  const parts = manifestParts((await (await rt.bucket.get(`${prefix}${MANIFEST}`))?.text()) ?? '', prefix);
  if (typeof parts === 'string' || parts.length === 0) throw new Error('No parts');
  const key = parts[0]?.key ?? '';
  await rt.call('owner', 'bigPart', prefix, key, BIG);
  await rt.call('owner', 'r2Gets');
  await copy(rt);
  expect(await copyState(rt)).toMatchObject({ job: null, failed: null, copied: { prefix } });
  const state = await rt.fake.state();
  expect(state.calls.filter((call) => call.key === key).map((call) => call.method)).toEqual(['create']);
  // What the fake received over the binding is those bytes: its own hash of them is Node's.
  expect(state.objects.find((object) => object.key === key)).toEqual({
    key,
    size_bytes: BIG,
    content_hash: dropboxHash(bigBytes(BIG)),
  });
  // Read twice: its content hash block by block, then the stream its create sent, at the same ETag.
  expect((await rt.call<string[]>('owner', 'r2Gets')).filter((read) => read === key)).toHaveLength(2);
}, 120_000);

it('finds a create whose answer was lost by its metadata, takes an existing key as copied, refuses a different one', async () => {
  const rt = await start();
  await rt.call('owner', 'seed', 30, 20);
  const done = await backup(rt, SLOT);
  const prefix = (await rt.call<Step>('owner', 'backupStep', done)).state?.last_key ?? '';
  const manifest = `${prefix}${MANIFEST}`;
  const parts = manifestParts((await (await rt.bucket.get(manifest))?.text()) ?? '', prefix);
  if (typeof parts === 'string' || parts.length < 2) throw new Error('Too few parts');
  const [first, second] = parts as [(typeof parts)[0], (typeof parts)[0]];
  // The second part is there already with the same bytes; the manifest key holds other bytes.
  await rt.fake.preload(
    second.key,
    new Uint8Array((await (await rt.bucket.get(second.key))?.arrayBuffer()) ?? new ArrayBuffer(0)),
  );
  await rt.fake.preload(manifest, new TextEncoder().encode('{"other": "synthetic"}'));
  // The first create lands but its answer is lost.
  await rt.fake.fault({ create: 1, land: true });
  const job = (await copyState(rt))?.job;
  await rt.call('owner', 'backupStep', job?.next_at ?? 0);
  expect((await copyState(rt))?.job).toMatchObject({
    errors: 1,
    stat_first: true,
    offset: 0,
    next_at: (job?.next_at ?? 0) + RETRY_MS,
  });
  await copy(rt);
  const calls = (await rt.fake.state()).calls;
  expect(calls.filter((call) => call.key === first.key).map((call) => call.method)).toEqual(['create', 'stat']);
  expect(calls.filter((call) => call.key === second.key).map((call) => call.method)).toEqual(['create', 'stat']);
  expect(await copyState(rt)).toMatchObject({
    job: null,
    copied: null,
    failed: { prefix, code: 'copy_conflict', jobs: 1 },
  });
  expect(await rt.fake.object(manifest)).toEqual(new TextEncoder().encode('{"other": "synthetic"}'));
  const ops = await rt.status();
  expect(ops.signals.find((signal) => signal.code === 'second_copy_failed')).toMatchObject({
    severity: 'warning',
    metrics: { copy_conflict: 1 },
  });
  expect(ops.counters.second_copy_at_ms).toBeUndefined();
  expect((await rt.call<{ second_copy: { status: string } }>('owner', 'status')).second_copy.status).toBe('failed');
}, 120_000);

it('copies nothing while a backup job runs, then the older backup and the newer one in turn', async () => {
  const rt = await start();
  await rt.call('owner', 'seed', 30, 20);
  const first = await backup(rt, SLOT);
  // The step that finished it ran the pull-back's check (one listing; the namespace is empty); the next starts the copy.
  expect((await rt.fake.state()).calls.map((call) => call.method)).toEqual(['list']);
  await rt.call<Step>('owner', 'backupStep', first);
  const older = (await copyState(rt))?.job?.prefix;
  // The next day's job starts before the copy's first step: every step of it is held.
  let at = SLOT + DAY;
  for (let index = 0; index < 30; index++) {
    const step = await rt.call<Step>('owner', 'backupStep', at);
    if (!step.state?.job) break;
    expect(await creates(rt)).toEqual([]);
    at = step.due;
  }
  expect(at).toBeGreaterThan(first);
  const newer = (await rt.call<Step>('owner', 'backupStep', at)).state?.last_key;
  expect(newer).not.toBe(older);
  // The step that finished it went on with the older backup's copy; once that completed, the newer one's began.
  await copy(rt);
  expect(await copyState(rt)).toMatchObject({ job: null, failed: null, copied: { prefix: newer } });
  const keys = (await creates(rt)).map((call) => call.key);
  expect(keys.filter((key) => key.endsWith(MANIFEST))).toEqual([
    `${older ?? ''}${MANIFEST}`,
    `${newer ?? ''}${MANIFEST}`,
  ]);
  // Each copy is its own backup's objects, the manifest after them.
  const olderKeys = keys.filter((key) => key.startsWith(older ?? '?'));
  expect(olderKeys.at(-1)).toBe(`${older ?? ''}${MANIFEST}`);
  expect(keys.indexOf(`${older ?? ''}${MANIFEST}`)).toBeLessThan(keys.findIndex((key) => key.startsWith(newer ?? '?')));
}, 120_000);

it('takes no copy step while a restore is unfinished, then goes on with its job once the restore is done', async () => {
  const rt = await start();
  await rt.call('owner', 'seed', 30, 20);
  // A day before SLOT: the job's first step is due by the real clock that the store's own Alarm reads.
  const done = await backup(rt, SLOT - DAY);
  const prefix = (await rt.call<Step>('owner', 'backupStep', done)).state?.last_key ?? '';
  const job = (await copyState(rt))?.job;
  expect(job).toMatchObject({ prefix, offset: 0 });
  expect(job?.next_at).toBeLessThan(Date.now());
  // The store emptied, as a new object is, and that backup restored into it: its Alarm runs only the restore's steps.
  await rt.call('owner', 'empty');
  expect(await rt.call('owner', 'beginRestore', prefix, Date.now())).toMatchObject({ status: 202 });
  for (let index = 0; (await rt.call<{ phase: string } | null>('owner', 'restore'))?.phase === 'running'; index++) {
    expect(index).toBeLessThan(20);
    await rt.call('owner', 'realAlarm');
  }
  expect(await rt.call('owner', 'restore')).toMatchObject({ phase: 'done' });
  // Nothing but the pull-back's check, which the step that finished the backup ran.
  expect((await rt.fake.state()).calls.map((call) => call.method)).toEqual(['list']);
  expect((await copyState(rt))?.job).toEqual(job);
  // The restored store backs itself up; the job goes on from its first object, and the new backup's copy after it.
  await backup(rt, Date.now());
  await copy(rt);
  const newer = (await copyState(rt))?.copied?.prefix ?? '';
  expect(newer).not.toBe(prefix);
  const parts = manifestParts((await (await rt.bucket.get(`${prefix}${MANIFEST}`))?.text()) ?? '', prefix);
  if (typeof parts === 'string') throw new Error(parts);
  const keys = (await creates(rt)).map((call) => call.key);
  expect(keys.filter((key) => key.startsWith(prefix))).toEqual([
    ...parts.map((part) => part.key),
    `${prefix}${MANIFEST}`,
  ]);
  expect(keys.filter((key) => key.endsWith(MANIFEST))).toEqual([`${prefix}${MANIFEST}`, `${newer}${MANIFEST}`]);
}, 120_000);

it('without the binding copies nothing, keeps no state and raises no signal', async () => {
  const rt = await start(false);
  await rt.call('owner', 'seed', 30, 20);
  const done = await backup(rt, SLOT);
  await rt.call('owner', 'backupStep', done + 60_000);
  expect(await copyState(rt)).toBeNull();
  expect((await rt.call<{ second_copy: unknown }>('owner', 'status')).second_copy).toEqual({
    status: 'not_configured',
    copied_at: null,
    backup_at: null,
    code: null,
    since: null,
  });
  const ops = await rt.status();
  expect(Object.keys(ops.counters).filter((name) => name.startsWith('second_copy'))).toEqual([]);
  expect(ops.signals.map((signal) => signal.code).filter((code) => code.startsWith('second_copy'))).toEqual([]);
}, 120_000);
