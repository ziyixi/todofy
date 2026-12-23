/**
 * ops.catalog.v1 through the links app's Ops entrypoint in workerd (src/ops.ts, src/backup-object.ts, src/ops-catalog.ts),
 * as Home's binding calls it, at the real clock on real D1 and R2: backup_now run by the LinksBackup object's Alarm to its
 * end and read back with getOpRun, idempotency, and the entrypoint's refusals. Synthetic links only.
 */
import { MANIFEST, LATEST } from '@ziyixi/backup-kit';
import { OpRunSchema } from '@ziyixi/proto/ops/catalog/v1/op_catalog_pb';
import type * as catalog from '@ziyixi/proto/ops/catalog/v1/op_catalog_wire';
import { OpsStatusSchema } from '@ziyixi/proto/ops/v1/ops_pb';
import type * as wire from '@ziyixi/proto/ops/v1/ops_wire';
import { fromWire } from '@ziyixi/proto/wire-json';
import { afterEach, expect, it } from 'vitest';
import { createLink, startHarness, type Harness, type OpsAnswer } from './harness.ts';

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

it('runs backup_now from the Alarm to its end, marked manual, once a day', async () => {
  h = await startHarness({ backups: true });
  expect(await opRun(h, 'runOp', input('00000009'))).toMatchObject({ state: 'refused', code: 'store_empty' });
  await createLink(h, 'docs', { target: 'https://example.com/docs' });
  const queued = await opRun(h, 'runOp', input('00000001'));
  expect(queued).toMatchObject({ op: 'backup_now', state: 'queued', code: null, finished_at: null, counters: {} });
  // The same run_id answers the same run; another input is refused, and so is a second run this UTC day.
  const again = await opRun(h, 'runOp', input('00000001'));
  expect(again).toMatchObject({ run_id: queued.run_id, started_at: queued.started_at });
  expect(await opRun(h, 'runOp', input('00000001', { via: 'owner_home' }))).toMatchObject({
    state: 'refused',
    code: 'run_id_reused',
  });
  const capped = await opRun(h, 'runOp', input('00000002'));
  expect(capped).toMatchObject({ state: 'refused', code: expect.stringMatching(/^(daily_cap|busy)$/) as string });
  expect(await h.ops('runOp', input('00000003', { via: 'someone' }))).toEqual({ error: 'invalid_input' });
  expect(await h.ops('runOp', input('00000003', { reason: 'free text' }))).toEqual({ error: 'invalid_input' });
  expect(await h.ops('getOpRun', `op-${day}-99999999`)).toEqual({ error: 'not_found' });
  expect(await h.ops('getOpRun', 'Not a run')).toEqual({ error: 'invalid_input' });

  await h.backupsDone(1);
  const bucket = await h.mf.getR2Bucket('BACKUPS', 'links');
  const latest = (await (await bucket.get(LATEST))?.json()) as { key: string };
  expect((await bucket.head(latest.key + MANIFEST))?.customMetadata).toEqual({ trigger: 'manual' });
  expect(await opRun(h, 'getOpRun', queued.run_id)).toMatchObject({
    state: 'succeeded',
    started_at: queued.started_at,
    counters: { rows: 3, parts: 3, bytes: expect.any(Number) as number },
  });
  // The daily job, due since the object is new, follows it, and Home's status is healthy.
  await h.backupsDone(2);
  expect(await status(h)).toMatchObject({ health: 'ok', signals: [], capabilities: ['op_catalog'] });
  const later = await opRun(h, 'runOp', input('00000004'));
  // Past 00:00 UTC since the run started, the backup it just made refuses it.
  expect(later).toMatchObject({ state: 'refused', code: sameDay(later, queued) ? 'daily_cap' : 'recent_backup' });
}, 120_000);

it('refuses backup_now without the backup bucket', async () => {
  h = await startHarness();
  const refused = await opRun(h, 'runOp', input('00000010'));
  expect(refused).toMatchObject({ state: 'refused', code: 'backup_unconfigured' });
  expect(await opRun(h, 'getOpRun', refused.run_id)).toEqual(refused);
  expect(await status(h)).toMatchObject({ health: 'ok', capabilities: ['op_catalog'] });
}, 120_000);
