/**
 * contracts/ops-v1 for Storage: the entrypoint `Ops`, which only Home binds. StorageState answers it: the status from
 * its own facts (ops-status.ts), the runs of ops.catalog.v1 from its ledger (op-runs.ts). Storage has no deferrable
 * background work, so it keeps no guard.
 */
import { opsEntrypoint } from '@ziyixi/ops-kit/entrypoint';
import { STATE_NAME, type Env } from './env.ts';
import type { StorageState } from './state.ts';

function state(env: Env): DurableObjectStub<StorageState> {
  const namespace = env.STORAGE as DurableObjectNamespace<StorageState>;
  return namespace.get(namespace.idFromName(STATE_NAME));
}

export const Ops = opsEntrypoint<Env>({
  status: (env) => state(env).opsStatus(),
  runs: {
    runOp: (env, input) => state(env).runOp(input),
    getOpRun: (env, runId) => state(env).getOpRun(runId),
  },
});
