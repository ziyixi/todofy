/** runOp's and getOpRun's answers on an `Ops` entrypoint, in both shapes (src/answers.ts). */
import { describe, expect, it } from 'vitest';
import {
  answerGetOpRun,
  answerOutcome,
  answerRunOp,
  InvalidInput,
  LedgerFull,
  readOutcome,
  runOutcome,
  type OpRun,
  type OpRunOutcome,
} from '../src/index.ts';
import { input } from './helpers.ts';

/** A stand-in for the ledger's answer: the entrypoint passes it through untouched. */
const RUN = { run_id: 'op-2026-11-28-0000a001', op: 'backup_now', state: 'queued' } as unknown as OpRun;

/** Whatever a call rejects with, as Home reads it (the code is the message). */
async function rejection(answer: Promise<unknown>): Promise<string> {
  try {
    await answer;
  } catch (error) {
    return error instanceof Error ? error.message : 'not an Error';
  }
  return 'resolved';
}

describe('answerRunOp and answerGetOpRun (an object that throws its rejection)', () => {
  it('read the input before the object, which a refused input never reaches', async () => {
    const reached: string[] = [];
    const object = () => {
      reached.push('object');
      return Promise.resolve(RUN);
    };
    expect(await rejection(answerRunOp({ ...input('op-2026-11-28-0000a001'), extra: 1 }, object))).toBe(
      'invalid_input',
    );
    expect(await rejection(answerGetOpRun('', () => object()))).toBe('invalid_input');
    expect(reached).toEqual([]);
    expect(await answerRunOp(input('op-2026-11-28-0000a001'), object)).toBe(RUN);
    expect(await answerGetOpRun('op-2026-11-28-0000a001', () => object())).toBe(RUN);
    expect(reached).toEqual(['object', 'object']);
  });

  it('hand getOpRun the run id it read, and answer a run it does not know with not_found', async () => {
    const asked: string[] = [];
    const none = (id: string) => {
      asked.push(id);
      return Promise.resolve(null);
    };
    expect(await rejection(answerGetOpRun('op-2026-11-28-0000a002', none))).toBe('not_found');
    expect(asked).toEqual(['op-2026-11-28-0000a002']);
  });

  it('keep every other rejection to the contract: a code passes, anything else is unavailable', async () => {
    const throwing = (message: string) => () => Promise.reject(new Error(message));
    expect(await rejection(answerRunOp(input('op-2026-11-28-0000a003'), throwing('unavailable')))).toBe('unavailable');
    expect(await rejection(answerRunOp(input('op-2026-11-28-0000a003'), throwing('SQLITE_BUSY: synthetic')))).toBe(
      'unavailable',
    );
    // runOp has no not_found: an object that says so is a bug, reported as unavailable.
    expect(await rejection(answerRunOp(input('op-2026-11-28-0000a003'), throwing('not_found')))).toBe('unavailable');
    expect(await rejection(answerGetOpRun('op-2026-11-28-0000a003', throwing('storage reset')))).toBe('unavailable');
  });
});

describe('runOutcome and readOutcome (the object answering an OpRunOutcome)', () => {
  it("map the ledger's refusals of an input and a full ledger to their codes, and rethrow a bug", () => {
    expect(runOutcome(() => RUN)).toEqual({ ok: RUN });
    expect(
      runOutcome(() => {
        throw new InvalidInput();
      }),
    ).toEqual({ error: 'invalid_input' });
    expect(
      runOutcome(() => {
        throw new LedgerFull();
      }),
    ).toEqual({ error: 'unavailable' });
    expect(() =>
      runOutcome(() => {
        throw new RangeError('synthetic bug');
      }),
    ).toThrow('synthetic bug');
  });

  it('read the run id strictly before the ledger, and answer not_found for none', () => {
    const asked: string[] = [];
    const ledger = (id: string): OpRun | null => {
      asked.push(id);
      return id === 'op-2026-11-28-0000a004' ? RUN : null;
    };
    expect(readOutcome(42, ledger)).toEqual({ error: 'invalid_input' });
    expect(asked).toEqual([]);
    expect(readOutcome('op-2026-11-28-0000a004', ledger)).toEqual({ ok: RUN });
    expect(readOutcome('op-2026-11-28-0000a005', ledger)).toEqual({ error: 'not_found' });
    expect(asked).toEqual(['op-2026-11-28-0000a004', 'op-2026-11-28-0000a005']);
  });
});

describe('answerOutcome (the entrypoint over such an object)', () => {
  const parsed = () => undefined;

  it("answers the object's run and rejects with its outcome's code", async () => {
    expect(await answerOutcome(parsed, () => Promise.resolve({ ok: RUN }))).toBe(RUN);
    for (const code of ['invalid_input', 'unavailable', 'not_found'] as const) {
      const outcome: OpRunOutcome = { error: code };
      expect(await rejection(answerOutcome(parsed, () => Promise.resolve(outcome)))).toBe(code);
    }
  });

  it('rejects a refused input with invalid_input and any other failure to read it with unavailable', async () => {
    let calls = 0;
    const object = () => {
      calls += 1;
      return Promise.resolve({ ok: RUN });
    };
    const refused = () => {
      throw new InvalidInput();
    };
    const broken = () => {
      throw new TypeError('synthetic');
    };
    expect(await rejection(answerOutcome(refused, object))).toBe('invalid_input');
    expect(await rejection(answerOutcome(broken, object))).toBe('unavailable');
    expect(calls).toBe(0);
  });

  it('reports an object that fails (reset, bug) as unavailable, never its message', async () => {
    expect(await rejection(answerOutcome(parsed, () => Promise.reject(new Error('not_found'))))).toBe('unavailable');
  });
});
