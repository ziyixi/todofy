/** The declared `Ops` entrypoint (src/entrypoint.ts): what each declaration answers and rejects with, in Node. */
import type * as wire from '@ziyixi/proto/ops/v1/ops_wire';
import { describe, expect, it, vi } from 'vitest';

vi.mock('cloudflare:workers', () => ({
  WorkerEntrypoint: class {
    readonly ctx: unknown;
    readonly env: unknown;
    constructor(ctx: unknown, env: unknown) {
      this.ctx = ctx;
      this.env = env;
    }
  },
}));

import { opsEntrypoint, type OpsDeclaration } from '../src/entrypoint.ts';
import { credentialFingerprint, type OpRun } from '../src/index.ts';
import { input } from './helpers.ts';

interface Env {
  readonly NAME: string;
  readonly KEY?: string;
}
const env: Env = { NAME: 'synthetic', KEY: 'synthetic-key-value' };
const context = { props: { app: 'other' } } as unknown as ExecutionContext;
const ID = 'op-2026-11-28-0000a001';
const RUN = { run_id: ID, op: 'backup_now', state: 'queued' } as unknown as OpRun;
const GUARD = { level: 'normal' } as unknown as wire.GuardState;
const status = (at: Env) => Promise.resolve({ app: at.NAME } as unknown as wire.OpsStatus);
const fails = (message: string) => () => Promise.reject(new Error(message));

function declared(declaration: Partial<OpsDeclaration<Env>>) {
  const runs = { runOp: fails('unused'), getOpRun: fails('unused') };
  const Ops = opsEntrypoint<Env>({ status, ...declaration, runs: declaration.runs ?? runs });
  return new Ops(context, env);
}

describe('status', () => {
  it("answers the app's status, read with its env", async () => {
    expect(await declared({}).status()).toEqual({ app: 'synthetic' });
  });

  it("answers for the app the binding's props name", async () => {
    const other = (_env: Env, props: unknown) => Promise.resolve(props as wire.OpsStatus);
    expect(await declared({ status: other }).status()).toEqual({ app: 'other' });
  });

  it('adds the fingerprints of the credentials the app declares', async () => {
    const credentials = { app: 'synthetic', names: ['KEY'] } as const;
    expect(await declared({ credentials }).status()).toEqual({
      app: 'synthetic',
      credentials: [{ name: 'KEY', fingerprint: await credentialFingerprint('synthetic', 'KEY', env.KEY ?? '') }],
    });
  });

  it('is unavailable when the app cannot answer, whatever it says', async () => {
    for (const message of ['SQLITE_ERROR: no such table', 'invalid_input'])
      await expect(declared({ status: fails(message) }).status()).rejects.toThrow(/^unavailable$/);
  });
});

describe('setGuard', () => {
  const shed = { level: 'normal' } as wire.SetGuardInput;

  it('is refused by an app that keeps no guard', async () => {
    await expect(declared({}).setGuard(shed)).rejects.toThrow(/^invalid_input$/);
  });

  it("answers the app's guard, given as it is or as an outcome", async () => {
    expect(await declared({ setGuard: () => Promise.resolve(GUARD) }).setGuard(shed)).toBe(GUARD);
    expect(await declared({ setGuard: () => Promise.resolve({ ok: GUARD }) }).setGuard(shed)).toBe(GUARD);
  });

  it("keeps the contract's codes and turns any other failure into unavailable", async () => {
    const refused = declared({ setGuard: () => Promise.resolve({ error: 'invalid_input' }) });
    await expect(refused.setGuard(shed)).rejects.toThrow(/^invalid_input$/);
    await expect(declared({ setGuard: fails('invalid_input') }).setGuard(shed)).rejects.toThrow(/^invalid_input$/);
    await expect(declared({ setGuard: fails('reset') }).setGuard(shed)).rejects.toThrow(/^unavailable$/);
  });
});

describe('operation runs', () => {
  it('are methods only of an app that declares them', () => {
    const Ops = opsEntrypoint<Env>({ status });
    const without = new Ops(context, env);
    expect('runOp' in without).toBe(false);
    expect('getOpRun' in without).toBe(false);
    expect('runOp' in declared({})).toBe(true);
  });

  it('read the input strictly before the object is asked', async () => {
    const asked: string[] = [];
    const runs = {
      runOp: () => (asked.push('runOp'), Promise.resolve(RUN)),
      getOpRun: () => (asked.push('getOpRun'), Promise.resolve(RUN)),
    };
    const ops = declared({ runs });
    await expect(ops.runOp({ ...input(ID), extra: 1 } as never)).rejects.toThrow(/^invalid_input$/);
    await expect(ops.getOpRun('')).rejects.toThrow(/^invalid_input$/);
    expect(asked).toEqual([]);
    expect(await ops.runOp(input(ID) as never)).toBe(RUN);
    expect(await ops.getOpRun(ID)).toBe(RUN);
    expect(asked).toEqual(['runOp', 'getOpRun']);
  });

  it('answer the same from an object that throws and from one that answers an outcome', async () => {
    const outcome = declared({
      runs: { runOp: () => Promise.resolve({ ok: RUN }), getOpRun: () => Promise.resolve({ error: 'not_found' }) },
    });
    expect(await outcome.runOp(input(ID) as never)).toBe(RUN);
    await expect(outcome.getOpRun(ID)).rejects.toThrow(/^not_found$/);
    const thrown = declared({ runs: { runOp: fails('invalid_input'), getOpRun: () => Promise.resolve(null) } });
    await expect(thrown.runOp(input(ID) as never)).rejects.toThrow(/^invalid_input$/);
    await expect(thrown.getOpRun(ID)).rejects.toThrow(/^not_found$/);
    const broken = declared({ runs: { runOp: fails('reset'), getOpRun: fails('reset') } });
    await expect(broken.runOp(input(ID) as never)).rejects.toThrow(/^unavailable$/);
    await expect(broken.getOpRun(ID)).rejects.toThrow(/^unavailable$/);
  });
});
