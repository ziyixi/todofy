import { WorkerEntrypoint } from 'cloudflare:workers';
import { describe, expect, it } from 'vitest';
import { credentialFingerprint } from '@ziyixi/ops-kit';
import { OpRunSchema } from '@ziyixi/proto/ops/catalog/v1/op_catalog_pb';
import { CanaryResultSchema, GuardStateSchema, OpsStatusSchema } from '@ziyixi/proto/ops/v1/ops_pb';
import type * as wire from '@ziyixi/proto/ops/v1/ops_wire';
import { fromWire } from '@ziyixi/proto/wire-json';
import type { DescMessage } from '@ziyixi/proto/protobuf';
import degraded from '../../../../contracts/ops-v1/fixtures/OpsStatus/todofy-degraded.json';
import shed from '../../../../contracts/ops-v1/fixtures/GuardState/shed-todofy.json';
import processing from '../../../../contracts/ops-v1/fixtures/CanaryResult/processing-paused.json';
import * as entrypoints from '../src/index.ts';
import { Mail } from '../src/mail.ts';
import { Ops } from '../src/ops.ts';
import { fakes, type CoreReply } from './helpers.ts';

const EVENT_ID = 'f8c1e9a0-1a98-4fb8-8ca1-4c0a3e710016';
// ops.catalog.v1 on the same entrypoint: a synthetic run as the core answers it.
const RUN_ID = 'op-2026-01-02-0a1b2c3d';
const RUN_INPUT = {
  run_id: RUN_ID,
  op: 'retry_stuck_events',
  target: null,
  until: null,
  reason: 'synthetic',
  via: 'agent',
} as const;
const RUN = {
  run_id: RUN_ID,
  op: 'retry_stuck_events',
  state: 'queued',
  code: null,
  started_at: '2026-01-02T03:04:05Z',
  finished_at: null,
  effect_until: null,
  counters: { events: 2, completed: 0, failed: 0, skipped: 0, spent_microusd: 0 },
} as const;

function entrypoint(reply: CoreReply) {
  const { env, core } = fakes({}, reply);
  return { ops: new Ops({} as ExecutionContext, env), core };
}

/** Whether `value` keeps ops-v1's rules as a producer writes them (a strict read; it throws otherwise). */
function valid(schema: DescMessage, value: unknown): boolean {
  return fromWire(schema, value, { strict: true }).unrecognized.length === 0;
}

async function rejection(promise: Promise<unknown>): Promise<string> {
  const error = await promise.then(
    () => undefined,
    (reason: unknown) => reason,
  );
  expect(error).toBeInstanceOf(Error);
  return (error as Error).message;
}

describe('the Ops entrypoint (contracts/ops-v1)', () => {
  it('answers status() with the core value, which must validate as OpsStatus', async () => {
    const { ops, core } = entrypoint(() => ({ ok: degraded }));
    const status = await ops.status();
    expect(status).toEqual(degraded);
    expect(valid(OpsStatusSchema, status)).toBe(true);
    expect(core.map((call) => [call.instance, call.method, call.args])).toEqual([['inbox-v1', 'ops_status', []]]);
  });

  it("adds the fingerprints of the vaulted secrets it holds to the core's status, never a value", async () => {
    const secrets = {
      MAIL_WEBHOOK_TOKEN_SHA256: 'synthetic-webhook-digest',
      REPORT_BASIC_AUTH_SHA256: 'synthetic-report-digest',
    };
    const { env } = fakes(secrets, () => ({ ok: degraded }));
    const status = await new Ops({} as ExecutionContext, env).status();
    expect(status.credentials).toEqual([
      {
        name: 'MAIL_WEBHOOK_TOKEN_SHA256',
        fingerprint: await credentialFingerprint(
          'todofy',
          'MAIL_WEBHOOK_TOKEN_SHA256',
          secrets.MAIL_WEBHOOK_TOKEN_SHA256,
        ),
      },
      {
        name: 'REPORT_BASIC_AUTH_SHA256',
        fingerprint: await credentialFingerprint(
          'todofy',
          'REPORT_BASIC_AUTH_SHA256',
          secrets.REPORT_BASIC_AUTH_SHA256,
        ),
      },
    ]);
    expect({ ...status, credentials: undefined }).toEqual({ ...degraded, credentials: undefined });
    expect(valid(OpsStatusSchema, status)).toBe(true);
    expect(JSON.stringify(status)).not.toContain('synthetic-');
  });

  it('passes setGuard input on as JSON text and returns the GuardState', async () => {
    const { ops, core } = entrypoint(() => ({ ok: shed }));
    const input = { level: 'shed', reason: 'd1_reads_high', until: '2026-09-30T00:00:00Z' } as const;
    const state: wire.GuardState = await ops.setGuard(input);
    expect(valid(GuardStateSchema, state)).toBe(true);
    expect(core[0]?.method).toBe('ops_set_guard');
    expect(JSON.parse(core[0]?.args[0] as string)).toEqual(input);
  });

  it('forwards canaryResult by event ID', async () => {
    const { ops, core } = entrypoint(() => ({ ok: processing }));
    expect(valid(CanaryResultSchema, await ops.canaryResult(EVENT_ID))).toBe(true);
    expect(core[0]?.args).toEqual([EVENT_ID]);
  });

  it("passes runOp input on as JSON text and getOpRun by run ID, returning the core's OpRun", async () => {
    const { ops, core } = entrypoint(() => ({ ok: RUN }));
    const run = await ops.runOp(RUN_INPUT);
    expect(run).toEqual(RUN);
    expect(valid(OpRunSchema, run)).toBe(true);
    expect(await ops.getOpRun(RUN_ID)).toEqual(RUN);
    expect(core.map((call) => call.method)).toEqual(['ops_run_op', 'ops_get_op_run']);
    expect(JSON.parse(core[0]?.args[0] as string)).toEqual(RUN_INPUT);
    expect(core[1]?.args).toEqual([RUN_ID]);
  });

  it.each(['invalid_input', 'busy', 'unavailable'])('rejects with the core error code %s', async (code) => {
    const { ops } = entrypoint(() => ({ error: code }));
    // The contract has one answer for a status that cannot be given.
    expect(await rejection(ops.status())).toBe('unavailable');
    expect(await rejection(ops.setGuard({ level: 'normal', reason: 'ok', until: null }))).toBe(code);
    expect(await rejection(ops.canaryResult(EVENT_ID))).toBe(code);
    expect(await rejection(ops.runOp(RUN_INPUT))).toBe(code);
    expect(await rejection(ops.getOpRun(RUN_ID))).toBe(code);
  });

  it("rejects getOpRun with the core's not_found for a run it does not hold", async () => {
    const { ops } = entrypoint(() => ({ error: 'not_found' }));
    expect(await rejection(ops.getOpRun(RUN_ID))).toBe('not_found');
  });

  it('rejects unavailable when the core call itself fails', async () => {
    const { ops } = entrypoint(() => {
      throw new Error('PythonError: Traceback (most recent call last) ...');
    });
    expect(await rejection(ops.status())).toBe('unavailable');
    expect(await rejection(ops.canaryResult(EVENT_ID))).toBe('unavailable');
    expect(await rejection(ops.runOp(RUN_INPUT))).toBe('unavailable');
  });

  it('refuses what it cannot pass on without waking the core', async () => {
    const { ops, core } = entrypoint(() => ({ ok: shed }));
    expect(await rejection(ops.canaryResult(7 as unknown as string))).toBe('invalid_input');
    expect(
      await rejection(ops.setGuard(undefined as unknown as { level: 'normal'; reason: string; until: null })),
    ).toBe('invalid_input');
    const cyclic: Record<string, unknown> = {};
    cyclic['self'] = cyclic;
    expect(await rejection(ops.setGuard(cyclic as never))).toBe('invalid_input');
    expect(await rejection(ops.runOp(undefined as never))).toBe('invalid_input');
    expect(await rejection(ops.getOpRun(7 as unknown as string))).toBe('invalid_input');
    expect(core).toEqual([]);
  });
});

describe('the entrypoints other Workers bind', () => {
  it('are Ops, Mail and the API: no ops digest on Ops, and none of the entrypoints retired on 2026-10-21', () => {
    const methods = new Set<string>();
    let level: unknown = Ops.prototype;
    while (level instanceof WorkerEntrypoint) {
      for (const name of Object.getOwnPropertyNames(level)) if (name !== 'constructor') methods.add(name);
      level = Object.getPrototypeOf(level);
    }
    expect([...methods].sort()).toEqual(['canaryResult', 'getOpRun', 'runOp', 'setGuard', 'status']);
    const named = Object.keys(entrypoints).filter((name) => name !== 'default');
    expect(named.sort()).toEqual(['Mail', 'Ops', 'TodofyUiApi']);
    expect(entrypoints.Mail).toBe(Mail);
    expect(entrypoints.Ops).toBe(Ops);
  });
});
