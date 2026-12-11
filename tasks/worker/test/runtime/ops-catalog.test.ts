/**
 * Tasks' ops.catalog.v1 (src/op-runs.ts, jobs.ts, backup-runner.ts) through the real Ops entrypoint in workerd, as
 * Home's binding reaches it, with the backup bucket bound and the real clock: a new object's backup_now runs a manual
 * backup from the jobs object's Alarm before the first daily one, which runs right after it; the manual backup stays
 * beside it under manual/, and the day's second run is refused. Then backup_verify reads the newest backup back from
 * the bucket, part by part, and the status reports its result. Refusals, idempotency, `run_id_reused`, `not_found` and
 * the contract's input rules are checked on the way. The fixed-clock cases are in test/op-runs.test.ts,
 * backup-verify.test.ts and backup-runner.test.ts. Synthetic rows only.
 */
import { afterAll, beforeAll, expect, test } from 'vitest';
import { LATEST, MANIFEST } from '../../src/backup-runner.ts';
import { startHarness, type Harness } from './harness.ts';

let harness: Harness;
let bucket: R2Bucket;
let ops: { fetch(url: string, init?: RequestInit): Promise<Response> };
beforeAll(async () => {
  harness = await startHarness({ backups: true });
  bucket = (await harness.mf.getR2Bucket('BACKUPS', 'tasks')) as unknown as R2Bucket;
  ops = (await harness.mf.getWorker('tasks-ops')) as unknown as typeof ops;
  await harness.db.batch([
    harness.db.prepare("INSERT INTO projects(id,title,created_at,updated_at) VALUES('work','Synthetic work',1,1)"),
    harness.db
      .prepare(
        `INSERT INTO tasks(id,title,project_id,sort_order,created_at,updated_at)
        SELECT printf('t%03d',value),'Synthetic task '||value,'work',value,value,value FROM json_each(?)`,
      )
      .bind(JSON.stringify(Array.from({ length: 120 }, (_, index) => index))),
  ]);
});
afterAll(async () => {
  await harness.dispose();
});

interface Run {
  run_id: string;
  op: string;
  state: string;
  code: string | null;
  started_at: string;
  finished_at: string | null;
  counters: Record<string, number>;
}
const input = (runId: string, extra: Record<string, unknown> = {}) => ({
  run_id: runId,
  op: 'backup_now',
  target: null,
  until: null,
  reason: 'backup_stale',
  via: 'agent',
  ...extra,
});
async function runOp(body: unknown): Promise<Run | { error: string }> {
  return (await (
    await ops.fetch('https://tasks-ops.internal/runOp', { method: 'POST', body: JSON.stringify(body) })
  ).json()) as Run | { error: string };
}
async function getOpRun(runId: string): Promise<Run | { error: string }> {
  return (await (await ops.fetch(`https://tasks-ops.internal/getOpRun?run_id=${encodeURIComponent(runId)}`)).json()) as
    Run | { error: string };
}
async function until<T>(read: () => Promise<T>, done: (value: T) => boolean): Promise<T> {
  const started = Date.now();
  for (;;) {
    const value = await read();
    if (done(value)) return value;
    expect(Date.now() - started).toBeLessThan(45_000);
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
}
async function json<T>(key: string): Promise<T> {
  const object = await bucket.get(key);
  if (!object) throw new Error(`Missing ${key}`);
  return (await object.json()) as T;
}
const prefixes = async (root: string) => (await bucket.list({ prefix: root, delimiter: '/' })).delimitedPrefixes;

test('refusals start nothing, the contract refuses bad input, and an unknown run is not_found', async () => {
  expect(await runOp(input('op-2026-11-28-0000b001', { op: 'restore_everything' }))).toMatchObject({
    state: 'refused',
    code: 'unknown_op',
  });
  expect(await runOp(input('op-2026-11-28-0000b002', { target: 'tasks' }))).toMatchObject({
    state: 'refused',
    code: 'invalid_argument',
  });
  expect(await runOp(input('op-2026-11-28-0000b003', { until: '2030-01-01T00:00:00Z' }))).toMatchObject({
    code: 'invalid_argument',
  });
  for (const bad of [
    input('op-2026-11-28-0000b004', { via: 'someone' }),
    input('op-2026-11-28-0000b005', { reason: 'Free text' }),
    input('Not a run id'),
    { ...input('op-2026-11-28-0000b006'), extra: 1 },
  ])
    expect(await runOp(bad), JSON.stringify(bad)).toEqual({ error: 'invalid_input' });
  expect(await getOpRun('op-2026-11-28-0000b999')).toEqual({ error: 'not_found' });
  expect(await getOpRun('Not a run id')).toEqual({ error: 'invalid_input' });
  // Nothing started: the object has no backup yet.
  expect(await prefixes('manual/')).toEqual([]);
  expect(await prefixes('backups/')).toEqual([]);
});

test("a new object's backup_now runs a manual backup from the Alarm, then the first daily one, once a UTC day", async () => {
  const runId = 'op-2026-11-28-0000c001';
  const accepted = await runOp(input(runId));
  expect(accepted).toMatchObject({ run_id: runId, op: 'backup_now', finished_at: null, counters: {} });
  expect(['queued', 'running']).toContain((accepted as Run).state);
  // The same input answers the same run; another input under its run_id is refused.
  expect(await runOp(input(runId))).toMatchObject({ run_id: runId, started_at: (accepted as Run).started_at });
  expect(await runOp(input(runId, { reason: 'owner_question' }))).toMatchObject({
    state: 'refused',
    code: 'run_id_reused',
  });
  const done = (await until(
    () => getOpRun(runId),
    (run) => 'state' in run && !['queued', 'running'].includes(run.state),
  )) as Run;
  expect(done).toMatchObject({ state: 'succeeded', code: null });
  expect(done.finished_at).not.toBeNull();
  expect(Object.keys(done.counters)).toEqual(['tables', 'rows', 'bytes']);
  const manual = await prefixes('manual/');
  expect(manual).toHaveLength(1);
  const manifest = await json<{ tasks: { tables: { name: string; rows: number }[] } }>(`${manual[0] ?? ''}${MANIFEST}`);
  // Sunday runs after 10:00 local time also create the weekly review task (121 instead of 120).
  const taskRows = (await harness.db.prepare('SELECT count(*) AS n FROM tasks').first<{ n: number }>())?.n ?? 0;
  expect(taskRows).toBeGreaterThanOrEqual(120);
  expect(manifest.tasks.tables.find((table) => table.name === 'tasks')?.rows).toBe(taskRows);
  expect(done.counters.tables).toBe(manifest.tasks.tables.length);
  expect(done.counters.rows).toBe(manifest.tasks.tables.reduce((sum, table) => sum + table.rows, 0));

  // The daily job was due at once on this new object: it runs right after the manual one and becomes latest.json,
  // and the manual backup stays beside it.
  const daily = await until(
    () => prefixes('backups/'),
    (found) => found.length === 1,
  );
  await until(
    () => json<{ key: string }>(LATEST),
    (latest) => latest.key === daily[0],
  );
  expect(await prefixes('manual/')).toEqual(manual);
  const status = (await (await ops.fetch('https://tasks-ops.internal/')).json()) as {
    capabilities: string[];
    signals: { code: string }[];
    last_backup_at: string | null;
  };
  expect(status.capabilities).toEqual(['op_catalog']);
  expect(status.last_backup_at).not.toBeNull();
  expect(status.signals.map((signal) => signal.code)).not.toContain('backup_failed');

  // The day's one run started: a second one is refused, and the first still reads as it ended.
  expect(await runOp(input('op-2026-11-28-0000c002'))).toMatchObject({ state: 'refused', code: 'daily_cap' });
  expect(await getOpRun(runId)).toEqual(done);
});

test('backup_verify checks the newest backup part by part from the Alarm, and the status reports it', async () => {
  const runId = 'op-2026-11-28-0000d001';
  const verify = (id: string) => ({ ...input(id), op: 'backup_verify', reason: 'owner_question' });
  const accepted = await runOp(verify(runId));
  expect(accepted).toMatchObject({ run_id: runId, op: 'backup_verify' });
  expect(['queued', 'running']).toContain((accepted as Run).state);
  const done = (await until(
    () => getOpRun(runId),
    (run) => 'state' in run && !['queued', 'running'].includes(run.state),
  )) as Run;
  const latest = await json<{ key: string }>(LATEST);
  const manifest = await json<{ tasks: { tables: { rows: number; parts: unknown[] }[] } }>(`${latest.key}${MANIFEST}`);
  expect(done).toMatchObject({
    state: 'succeeded',
    code: null,
    counters: {
      parts: manifest.tasks.tables.reduce((sum, table) => sum + table.parts.length, 0),
      rows: manifest.tasks.tables.reduce((sum, table) => sum + table.rows, 0),
      failed_parts: 0,
    },
  });
  const status = (await (await ops.fetch('https://tasks-ops.internal/')).json()) as {
    counters: Record<string, number>;
    signals: { code: string }[];
    last_backup_at: string | null;
  };
  expect(status.counters.backup_verify_ok).toBe(1);
  expect(status.counters.backup_verify_at_ms).toBe(Date.parse(done.finished_at ?? ''));
  expect(status.counters.backup_verify_backup_at_ms).toBe(Date.parse(status.last_backup_at ?? ''));
  expect(status.signals.map((signal) => signal.code)).not.toContain('backup_verify_failed');
  expect(await runOp(verify('op-2026-11-28-0000d002'))).toMatchObject({ state: 'refused', code: 'daily_cap' });
});
