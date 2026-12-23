/**
 * The operations Home starts (src/op-runs.ts, run by @ziyixi/backup-kit's host in src/store.ts) on the real
 * SubscriptionStore schema, Durable Object SQLite and KV, and R2 in workerd, through the Ops entrypoint as Home calls it
 * (a real service binding to the `owner` object), with the backup stepped at fixed clocks through test-store.ts:
 * backup_now from queued to succeeded, idempotent per run_id, beside a daily schedule it leaves alone; the refusals of a
 * new object, which still takes a restore; no run while a restore is unfinished, and the ledger restored with the store;
 * the restores of the manual backup itself (its own run lost, still counted toward the day) and of a schema version 1
 * backup (no ledger); backup_verify and what the status says of it. Last, ops-v1's guard (src/guard.ts): Home's shed
 * through setGuard, its bound and idempotency, the status's guard and signal, no setGuard while a restore is unfinished,
 * and no shed in a backup or a restore. What the ledger, the job and the check do in every app is tested with the shared
 * packages. Synthetic rows only.
 */
import { OpRunSchema } from '@ziyixi/proto/ops/catalog/v1/op_catalog_pb';
import type * as catalog from '@ziyixi/proto/ops/catalog/v1/op_catalog_wire';
import { GuardStateSchema, OpsStatusSchema } from '@ziyixi/proto/ops/v1/ops_pb';
import type * as wire from '@ziyixi/proto/ops/v1/ops_wire';
import { fromWire } from '@ziyixi/proto/wire-json';
import { newestSlot, nextSlot } from '@ziyixi/worker-jobs';
import { afterEach, expect, it } from 'vitest';
import { CONTINUE_MS, LATEST, MANIFEST } from '@ziyixi/backup-kit';
import { JOBS } from '../../src/jobs.ts';
import type { RestoreState } from '../../src/restore.ts';
import { cleanUp, json, ops, startStore, type Dump, type OpsAnswer, type Step } from './harness.ts';

const DAY = 86_400_000;
afterEach(cleanUp);

/** The store with Home's calls: a run and a status are read strictly, with the contract's rules. */
async function start() {
  const store = await startStore();
  const call = (method: string, ...args: unknown[]): Promise<OpsAnswer> => ops(store.runtime, method, ...args);
  async function run(method: 'runOp' | 'getOpRun', arg: unknown): Promise<catalog.OpRun> {
    const answer = await call(method, arg);
    if (!('ok' in answer)) throw new Error(`${method} rejected: ${answer.error}`);
    fromWire(OpRunSchema, answer.ok as never, { strict: true });
    return answer.ok as catalog.OpRun;
  }
  async function status(): Promise<wire.OpsStatus> {
    const answer = await call('status');
    if (!('ok' in answer)) throw new Error(`status rejected: ${answer.error}`);
    fromWire(OpsStatusSchema, answer.ok as never, { strict: true });
    return answer.ok as wire.OpsStatus;
  }
  /** A new object's first look for a backup, some days ago: it found none, and the store serves. */
  const settle = (object: string) => store.call(object, 'backupStep', Date.now() - 4 * DAY);
  return { ...store, ops: call, run, status, settle };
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
  expect(after.at(-1)?.state).toMatchObject({ status: 'ok', job: null });
  expect(after.at(-1)?.due).toBe(nextSlot(JOBS['personal-mcp-backup'], after.at(-1)?.at ?? 0));
  expect(await prefixes(rt.bucket)).toEqual([...earlier, after.at(-1)?.state?.last_key]);
}

it('runs backup_now from queued to succeeded through Ops, idempotent per run_id, and leaves the daily schedule alone', async () => {
  const rt = await start();
  await rt.settle('owner');
  expect(await rt.status()).toMatchObject({ app: 'personal-mcp', capabilities: ['guard', 'op_catalog'] });
  // A new object has nothing to back up; the refusal is no data, so the object still takes a restore.
  expect(await rt.run('runOp', input('00000001'))).toMatchObject({ state: 'refused', code: 'store_empty' });
  expect(await rt.call('owner', 'beginRestore', 'backups/2020-01-01T000000Z/', Date.now())).toMatchObject({
    status: 404,
    error: 'backup_not_found',
  });

  // A scheduled backup two days ago: its next slot has passed, and it is not recent.
  await rt.call('owner', 'seed', 300, 200);
  const twoDaysAgo = newestSlot(JOBS['personal-mcp-backup'], Date.now() - 2 * DAY) ?? 0;
  const scheduled = (await rt.job('owner', twoDaysAgo)).at(-1);
  const nextScheduled = scheduled?.due ?? 0;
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
  });
  expect(done?.due).toBe(nextScheduled);
  await expectManualBackup(rt, id, prefix, done?.at ?? 0);
  // The scheduled job that fell due while it ran starts at the next step and keeps both backups.
  await expectScheduledAfter(rt, (done?.at ?? 0) + CONTINUE_MS, [scheduled?.state?.last_key, prefix]);
});

it('answers no run while a restore is unfinished, and restores the ledger with the store', async () => {
  const rt = await start();
  await rt.settle('owner');
  // The source: a manual backup that ended, then a scheduled one that holds its run.
  await rt.call('source', 'seed', 5, 5);
  const id = `op-${today()}-00000030`;
  expect(await rt.call('source', 'runOp', input('00000030'))).toMatchObject({ ok: { state: 'queued' } });
  await rt.job('source', Date.now());
  const { ok: ended } = await rt.call<{ ok: catalog.OpRun }>('source', 'getOpRun', id);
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
});

it('restores the manual backup itself with its own run lost, and a schema version 1 backup without the ledger', async () => {
  const rt = await start();
  for (const object of ['owner', 'legacy']) await rt.settle(object);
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
  expect(await rt.call('source', 'runOp', input('00000040'))).toMatchObject({ ok: { state: 'queued' } });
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
  expect(await rt.call('legacy', 'runOp', input('00000043'))).toMatchObject({
    ok: { state: 'refused', code: 'store_empty' },
  });
  const legacy = await restore('legacy', scheduled);
  expect(legacy?.verification?.map((item) => item.name)).not.toContain('op_runs');
  expect(await rt.call('legacy', 'exec', 'SELECT count(*) AS n FROM op_runs')).toEqual([{ n: 0 }]);
});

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
  await rt.settle('owner');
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
});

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
});
