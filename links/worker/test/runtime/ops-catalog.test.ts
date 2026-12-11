/**
 * ops.catalog.v1 through the links app's Ops entrypoint in workerd (src/ops.ts, src/backup-alarm.ts, src/ops-catalog.ts),
 * as Home's binding calls it, at the real clock on real D1 and R2: backup_now queued, its manual job run by the
 * LinksBackup object's Alarm to its end and read back with getOpRun, the status keeping backup_failed while the job runs
 * and clearing it and backup_stale once it succeeded, the schedule staying where it was, idempotency, and every refusal
 * of the entrypoint. Synthetic links only.
 */
import { OpRunSchema } from '@ziyixi/proto/ops/catalog/v1/op_catalog_pb';
import type * as catalog from '@ziyixi/proto/ops/catalog/v1/op_catalog_wire';
import { OpsStatusSchema } from '@ziyixi/proto/ops/v1/ops_pb';
import type * as wire from '@ziyixi/proto/ops/v1/ops_wire';
import { fromWire } from '@ziyixi/proto/wire-json';
import { afterEach, expect, it } from 'vitest';
import { MANIFEST, MANUAL_TRIGGER, STATE, type BackupState } from '../../src/backup-runner.ts';
import { createLink, startHarness, type Harness, type OpsAnswer } from './harness.ts';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const day = new Date().toISOString().slice(0, 10);
const input = (suffix: string, fields: Record<string, unknown> = {}) => ({
  run_id: `op-${day}-${suffix}`,
  op: 'backup_now',
  target: null,
  until: null,
  reason: 'backup_failed',
  via: 'agent',
  ...fields,
});

let h: Harness | undefined;
afterEach(async () => {
  await h?.dispose();
  h = undefined;
});

/** The answer's value, read strictly with the contract's rules, as Home reads it. */
function value(answer: OpsAnswer, schema: typeof OpsStatusSchema | typeof OpRunSchema): unknown {
  if (!('ok' in answer)) throw new Error(`rejected: ${answer.error}`);
  fromWire(schema, answer.ok as never, { strict: true });
  return answer.ok;
}
const opRun = async (harness: Harness, method: 'runOp' | 'getOpRun', arg: unknown) =>
  value(await harness.ops(method, arg), OpRunSchema) as catalog.OpRun;
/**
 * Whether two runs started on the same UTC day by the object's own clock (their started_at): the daily limit counts that
 * day, so a test that crosses 00:00 UTC expects the next rule's refusal instead.
 */
const sameDay = (a: catalog.OpRun, b: catalog.OpRun) => a.started_at.slice(0, 10) === b.started_at.slice(0, 10);
const status = async (harness: Harness) => value(await harness.ops('status'), OpsStatusSchema) as wire.OpsStatus;

async function bucket(harness: Harness): Promise<R2Bucket> {
  return (await harness.mf.getR2Bucket('BACKUPS', 'links')) as unknown as R2Bucket;
}
async function readState(harness: Harness): Promise<BackupState> {
  const object = await (await bucket(harness)).get(STATE);
  if (!object) throw new Error('no state.json');
  return object.json<BackupState>();
}
async function putState(harness: Harness, fields: Partial<BackupState>): Promise<void> {
  const now = Date.now();
  const state: BackupState = {
    since: now - 10 * DAY,
    next_run: now + 6 * HOUR,
    failed_jobs: 0,
    status: 'ok',
    last_backup_at: null,
    last_key: '',
    error_code: '',
    job: null,
    ...fields,
  };
  await (await bucket(harness)).put(STATE, JSON.stringify(state));
}

it('runs backup_now from the Alarm to its end, kept apart from the schedule, and clears the failure', async () => {
  h = await startHarness({ backups: true });
  // The last job failed and the last complete backup is four days old; the scheduled retry is due in six hours.
  const now = Date.now();
  await putState(h, {
    failed_jobs: 1,
    status: 'failed',
    last_backup_at: now - 4 * DAY,
    last_key: 'backups/2026-01-01T052500Z/',
    error_code: 'storage_error',
  });
  const written = await readState(h);
  // The owner's first request arms the Alarm, which finds nothing due and sleeps until the retry.
  for (const key of ['alpha', 'beta', 'gamma']) await createLink(h, key, { target: `https://example.com/${key}` });
  expect(await h.alarmRun(1)).toEqual({ step: 'idle', next: written.next_run });
  const before = await status(h);
  expect(before).toMatchObject({ health: 'degraded', capabilities: ['op_catalog'] });
  expect(before.signals.map((signal) => signal.code)).toEqual(['backup_stale', 'backup_failed']);

  const queued = await opRun(h, 'runOp', input('00000001'));
  expect(queued).toMatchObject({
    run_id: `op-${day}-00000001`,
    op: 'backup_now',
    state: 'queued',
    code: null,
    finished_at: null,
    counters: {},
  });
  // The same run_id answers the same run (queued, or running once the Alarm started its job); another input is
  // refused, and so is a second run this UTC day.
  const again = await opRun(h, 'runOp', input('00000001'));
  expect(again).toMatchObject({ run_id: queued.run_id, started_at: queued.started_at, finished_at: null });
  expect(['queued', 'running']).toContain(again.state);
  expect(await opRun(h, 'runOp', input('00000001', { via: 'owner_home' }))).toMatchObject({
    state: 'refused',
    code: 'run_id_reused',
  });
  // Past 00:00 UTC since the run was queued, the open run refuses it.
  const capped = await opRun(h, 'runOp', input('00000002'));
  expect(capped).toMatchObject({ state: 'refused', code: sameDay(capped, queued) ? 'daily_cap' : 'busy' });
  expect(await h.ops('runOp', input('00000003', { via: 'someone' }))).toEqual({ error: 'invalid_input' });
  expect(await h.ops('runOp', input('00000003', { reason: 'free text' }))).toEqual({ error: 'invalid_input' });
  expect(await h.ops('getOpRun', `op-${day}-99999999`)).toEqual({ error: 'not_found' });
  expect(await h.ops('getOpRun', 'Not a run')).toEqual({ error: 'invalid_input' });

  // runOp brought the Alarm forward: its run starts the manual job, then each step, brought forward as well.
  let run = await h.alarmRun(2);
  expect(run.step).toBe('plan');
  expect(await opRun(h, 'getOpRun', queued.run_id)).toMatchObject({ state: 'running', finished_at: null });
  expect((await readState(h)).job).toMatchObject({
    run_id: queued.run_id,
    prefix: expect.stringMatching(/^backups\/\d{4}-\d{2}-\d{2}T\d{6}Z\/$/) as unknown,
  });
  // A job that runs does not clear the failure (Home's check that the condition is gone): only its success does.
  for (let runs = 3; run.step !== 'finish'; runs++) {
    expect(runs).toBeLessThan(20);
    expect(
      (await status(h)).signals.map((signal) => signal.code),
      run.step,
    ).toEqual(['backup_stale', 'backup_failed']);
    await h.arm(true);
    run = await h.alarmRun(runs);
  }
  // Done: the Alarm sleeps until the scheduled retry, which the manual job left where it was.
  expect(run.next).toBe(written.next_run);
  expect(await h.arm()).toBe(written.next_run);
  const done = await readState(h);
  expect(done).toMatchObject({ status: 'ok', error_code: '', failed_jobs: 1, next_run: written.next_run, job: null });
  const manifest = await (
    await (await bucket(h)).get(`${done.last_key}${MANIFEST}`)
  )?.json<{ links: { tables: { rows: number; bytes: number }[] } }>();
  const rows = manifest?.links.tables.reduce((sum, table) => sum + table.rows, 0) ?? 0;
  const bytes = manifest?.links.tables.reduce((sum, table) => sum + table.bytes, 0) ?? 0;
  // Three links, their first revisions and the three create requests.
  expect(rows).toBe(9);
  expect((await (await bucket(h)).head(`${done.last_key}${MANIFEST}`))?.customMetadata).toEqual({
    trigger: MANUAL_TRIGGER,
  });
  const succeeded = await opRun(h, 'getOpRun', queued.run_id);
  expect(succeeded).toEqual({
    ...queued,
    state: 'succeeded',
    finished_at: new Date(done.last_backup_at ?? 0).toISOString(),
    counters: { rows, bytes },
  });
  expect(await opRun(h, 'runOp', input('00000001'))).toEqual(succeeded);

  // Home's next status: healthy again, the new backup's time.
  const after = await status(h);
  expect(after).toMatchObject({
    health: 'ok',
    signals: [],
    counters: { database_ready: 1 },
    capabilities: ['op_catalog'],
  });
  expect(Date.parse(after.last_backup_at ?? '')).toBe(done.last_backup_at);
  // Past 00:00 UTC since the run was queued, the backup it just made refuses it.
  const later = await opRun(h, 'runOp', input('00000004'));
  expect(later).toMatchObject({ state: 'refused', code: sameDay(later, queued) ? 'daily_cap' : 'recent_backup' });
  // Nothing of the links in the Worker's log lines.
  expect(h.logs.join('\n')).not.toMatch(/alpha|beta|gamma|example\.com/);
}, 120_000);

it('refuses while a backup job runs or is due and after a recent complete backup, and records nothing it did not start', async () => {
  h = await startHarness({ backups: true });
  // No state yet: the next Alarm starts a scheduled job at once.
  const due = await opRun(h, 'runOp', input('00000005'));
  expect(due).toMatchObject({ state: 'refused', code: 'busy' });
  const now = Date.now();
  await putState(h, {
    job: {
      prefix: 'backups/2026-01-01T052500Z/',
      started_at: now,
      planned: false,
      schema_version: '',
      mark: null,
      errors: 0,
      cursors: [],
    },
  });
  expect(await opRun(h, 'runOp', input('00000006'))).toMatchObject({ state: 'refused', code: 'busy' });
  await putState(h, { next_run: now - 1000, last_backup_at: now - 2 * DAY });
  expect(await opRun(h, 'runOp', input('00000007'))).toMatchObject({ state: 'refused', code: 'busy' });
  await putState(h, { last_backup_at: now - HOUR });
  expect(await opRun(h, 'runOp', input('00000008'))).toMatchObject({ state: 'refused', code: 'recent_backup' });
  // A refused run answers as refused again, whatever changed since; refusals never count toward the daily limit.
  await putState(h, { last_backup_at: now - 21 * HOUR });
  expect(await opRun(h, 'runOp', input('00000005'))).toEqual(due);
  expect(await opRun(h, 'runOp', input('00000009'))).toMatchObject({ state: 'queued' });
}, 120_000);

it('refuses backup_now without the backup bucket', async () => {
  h = await startHarness();
  const refused = await opRun(h, 'runOp', input('00000010'));
  expect(refused).toMatchObject({ state: 'refused', code: 'backup_unconfigured' });
  expect(await opRun(h, 'getOpRun', refused.run_id)).toEqual(refused);
  expect(await status(h)).toMatchObject({ health: 'ok', capabilities: ['op_catalog'] });
}, 120_000);
