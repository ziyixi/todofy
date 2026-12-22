/**
 * runOp's and getOpRun's answers on an app's `Ops` entrypoint (contracts/ops-v1 "Operation runs"): the input read
 * strictly in the Worker before the object that keeps the ledger is reached, the run as the ledger answers it, and every
 * rejection one of the contract's codes (`not_found` for a run getOpRun does not know). Two shapes, as the apps' objects
 * answer: one throws its rejection, the other answers an OpRunOutcome (`runOutcome` and `readOutcome` in the object).
 * The declared entrypoint (entrypoint.ts) takes both.
 */
import {
  InvalidInput,
  LedgerFull,
  OP_CATALOG_ERROR_CODES,
  opsCall,
  parseRunId,
  parseRunOpInput,
  type OpRun,
} from './wire.ts';

/** runOp on an `Ops` entrypoint: the input read strictly first, then `run`; it rejects with ops-v1's codes only. */
export function answerRunOp(input: unknown, run: () => Promise<OpRun>): Promise<OpRun> {
  return opsCall(async () => {
    parseRunOpInput(input);
    return await run();
  });
}

/**
 * getOpRun on an `Ops` entrypoint: the run id read strictly first, then `read`; `not_found` when the app has no such
 * run (never started, or forgotten after its retention); any other rejection is one of ops-v1's codes.
 */
export function answerGetOpRun(runId: unknown, read: (runId: string) => Promise<OpRun | null>): Promise<OpRun> {
  return opsCall(async () => {
    const run = await read(parseRunId(runId));
    if (run === null) throw new Error('not_found');
    return run;
  }, OP_CATALOG_ERROR_CODES);
}

/** An object's answer to its `Ops` entrypoint for runOp or getOpRun: the run, or the code the entrypoint rejects with. */
export type OpRunOutcome = { readonly ok: OpRun } | { readonly error: 'invalid_input' | 'unavailable' | 'not_found' };

/**
 * runOp in the object: the ledger's run, `invalid_input` for an input the contract refuses (InvalidInput) and
 * `unavailable` for a full ledger (LedgerFull); anything else is thrown.
 */
export function runOutcome(run: () => OpRun): OpRunOutcome {
  try {
    return { ok: run() };
  } catch (error) {
    if (error instanceof InvalidInput) return { error: 'invalid_input' };
    if (error instanceof LedgerFull) return { error: 'unavailable' };
    throw error;
  }
}

/** getOpRun in the object: the run id read strictly (`invalid_input`), then the ledger's run, or `not_found`. */
export function readOutcome(runId: unknown, read: (runId: string) => OpRun | null): OpRunOutcome {
  let id: string;
  try {
    id = parseRunId(runId);
  } catch (error) {
    if (error instanceof InvalidInput) return { error: 'invalid_input' };
    throw error;
  }
  const run = read(id);
  return run === null ? { error: 'not_found' } : { ok: run };
}
