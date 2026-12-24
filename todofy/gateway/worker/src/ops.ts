/**
 * The ops-v1 surface of Todofy (contracts/ops-v1/README.md): the declared entrypoint `Ops` (@ziyixi/ops-kit/entrypoint)
 * that Home binds with
 *
 *   [[services]]  binding = "TODOFY"  service = "todofy"  entrypoint = "Ops"
 *
 * TodofyCore answers every method (coordinator.ts), as `{ok}` or `{error}`: it keeps the guard and the run ledger and
 * does the work (../../../worker/src/runtime/ops.ts, op-catalog.ts). Structured inputs go to it as JSON text, which it
 * reads strictly. A core that fails or does not answer in time rejects `unavailable`. Besides the declared methods Home
 * asks Todofy, the consumer of its synthetic mail, what became of one (CanaryConsumerService).
 */
import { InvalidInput, opsCall } from '@ziyixi/ops-kit';
import { opsEntrypoint } from '@ziyixi/ops-kit/entrypoint';
import type * as ops from '@ziyixi/proto/ops/v1/ops_wire';
import { coordinator, type OpsAnswer } from './coordinator.ts';
import type { Env } from './env.ts';

/** JSON text of an RPC argument; anything JSON cannot carry is invalid input. */
function json(value: unknown): string {
  // undefined (or a function) would stringify to undefined, whatever the lib type says.
  if (value === undefined || typeof value === 'function') throw new InvalidInput();
  try {
    return JSON.stringify(value);
  } catch {
    throw new InvalidInput(); // a cycle or a BigInt
  }
}

async function settled<T>(answer: Promise<OpsAnswer<T>>): Promise<T> {
  const { ok, error } = (await answer) as { ok: T; error?: string };
  if (error !== undefined) throw new Error(error);
  return ok;
}

export class Ops
  extends opsEntrypoint<Env>({
    status: (env) => settled(coordinator(env).ops_status()),
    setGuard: async (env, input) => settled(coordinator(env).ops_set_guard(json(input))),
    runs: {
      runOp: async (env, input) => settled(coordinator(env).ops_run_op(json(input))),
      getOpRun: (env, runId) => settled(coordinator(env).ops_get_op_run(runId)),
    },
  })
  implements ops.CanaryConsumerService
{
  canaryResult(eventId: string): Promise<ops.CanaryResult> {
    return opsCall(async () => {
      if (typeof eventId !== 'string') throw new InvalidInput();
      return settled(coordinator(this.env).ops_canary_result(eventId));
    });
  }
}
