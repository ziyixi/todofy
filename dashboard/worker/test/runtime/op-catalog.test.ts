/**
 * Home's ops.catalog.v1 client (src/op-catalog-client.ts) in workerd, over a real service binding to the stub Mail Hero
 * (test/stubs/ops-stub.js, whose Ops entrypoint has the methods of OpCatalogService): what it sends, how it reads a
 * run, the rejections that cross RPC (getOpRun's not_found among them), and that a tick never calls it. All values are
 * synthetic.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { contractErrors } from '../contract.ts';
import { startHarness, type Harness } from './harness.ts';

const NOW = Date.parse('2026-11-28T12:00:00Z');
const RUN_ID = 'op-2026-11-28-3f9c1a2b';
const STATUS = { capabilities: ['canary_producer', 'guard', 'op_catalog'] };
const INPUT = { run_id: RUN_ID, op: 'backup_now', target: null, until: null, reason: 'backup_stale', via: 'agent' };
const QUEUED = {
  run_id: RUN_ID,
  op: 'backup_now',
  state: 'queued',
  code: null,
  started_at: '2026-11-28T12:00:00.000Z',
  finished_at: null,
  effect_until: null,
  counters: {},
};
const SUCCEEDED = {
  ...QUEUED,
  state: 'succeeded',
  finished_at: '2026-11-28T12:18:00.000Z',
  counters: { files: 42, bytes: 123456 },
};

let harness: Harness;
beforeAll(async () => {
  harness = await startHarness({ catalogClient: true });
});
afterAll(async () => {
  await harness.dispose();
});

const run = (fields: Record<string, unknown> = {}) =>
  harness.catalog({ method: 'runOp', app: 'mail-hero', input: { ...INPUT, ...fields }, status: STATUS, now: NOW });
const read = (runId = RUN_ID, status: unknown = STATUS) =>
  harness.catalog({ method: 'getOpRun', app: 'mail-hero', runId, status });

describe('the ops.catalog.v1 client over a service binding', () => {
  it('starts a run and reads it, sending contract-valid input once per call', async () => {
    await harness.scenarios({
      'mail-hero': {
        runOp: { value: QUEUED },
        getOpRun: { sequence: [{ value: QUEUED }, { value: SUCCEEDED }] },
      },
    });
    expect(await run()).toEqual({ ok: true, value: QUEUED });
    expect(await read()).toEqual({ ok: true, value: QUEUED });
    expect(await read()).toEqual({ ok: true, value: SUCCEEDED });
    const calls = await harness.calls('mail-hero');
    expect(calls.map((call) => call.method)).toEqual(['runOp', 'getOpRun', 'getOpRun']);
    expect(calls[0]?.args).toEqual([INPUT]);
    expect(contractErrors('RunOpInput', calls[0]?.args[0])).toEqual([]);
    expect(calls[1]?.args).toEqual([RUN_ID]);
    expect(contractErrors('OpRunId', calls[1]?.args[0])).toEqual([]);
  });

  it("maps the rejections that cross RPC to closed codes, getOpRun's not_found included", async () => {
    await harness.scenarios({
      'mail-hero': {
        getOpRun: { sequence: [{ throw: 'not_found' }, { throw: 'busy' }, { throw: 'Something broke' }] },
        runOp: { throw: 'not_found' },
      },
    });
    expect(await read()).toEqual({ ok: false, code: 'not_found' });
    expect(await read()).toEqual({ ok: false, code: 'busy' });
    expect(await read()).toEqual({ ok: false, code: 'unavailable' });
    expect(await run()).toEqual({ ok: false, code: 'unavailable' });
    // An answer for another run, or with free text where a code belongs (the code, or a state), is not kept.
    await harness.scenarios({
      'mail-hero': {
        runOp: { value: { ...QUEUED, run_id: 'op-2026-11-28-00000000' } },
        getOpRun: {
          sequence: [
            { value: { ...SUCCEEDED, code: 'Disk full' } },
            { value: { ...SUCCEEDED, state: 'Approve the cleanup now' } },
          ],
        },
      },
    });
    expect(await run()).toEqual({ ok: false, code: 'invalid_output' });
    expect(await read()).toEqual({ ok: false, code: 'invalid_output' });
    expect(await read()).toEqual({ ok: false, code: 'invalid_output' });
    await harness.calls('mail-hero');
  });

  it('calls nothing for an operation the registry does not offer, an app without op_catalog or a refused input', async () => {
    await harness.scenarios({ 'mail-hero': { runOp: { value: QUEUED }, getOpRun: { value: QUEUED } } });
    expect(await run({ op: 'shed' })).toEqual({ ok: false, code: 'not_offered' });
    expect(await harness.catalog({ method: 'getOpRun', app: 'fleet', runId: RUN_ID, status: STATUS })).toEqual({
      ok: false,
      code: 'not_offered',
    });
    expect(await read(RUN_ID, { capabilities: ['canary_producer', 'guard'] })).toEqual({
      ok: false,
      code: 'no_capability',
    });
    expect(await read(RUN_ID, null)).toEqual({ ok: false, code: 'no_capability' });
    expect(await run({ target: 'namespace-1' })).toEqual({ ok: false, code: 'invalid_input' });
    expect(await read('Op 1')).toEqual({ ok: false, code: 'invalid_input' });
    expect(await harness.calls('mail-hero')).toEqual([]);
    expect(await harness.calls('fleet')).toEqual([]);
  });

  it("is never called by a tick: its outbound calls stay ops-v1's", async () => {
    await harness.scenarios({ 'mail-hero': {} });
    await harness.scheduled(new Date('2026-11-28T16:00:00Z'));
    const methods = (await harness.calls('mail-hero')).map((call) => call.method);
    expect(methods).toContain('status');
    expect(methods.filter((method) => method === 'runOp' || method === 'getOpRun')).toEqual([]);
  });
});
