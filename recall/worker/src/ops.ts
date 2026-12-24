/**
 * Recall's declared `Ops` (contracts/ops-v1, @ziyixi/ops-kit/entrypoint), which the dashboard reaches through its
 * service binding. RecallState answers the status (ops-status.ts, ../../docs/design.md §9) and keeps the operation runs
 * (ops-catalog.ts). Recall has no guard.
 */
import { opsEntrypoint } from '@ziyixi/ops-kit/entrypoint';
import { RECALL_OBJECT, type Env } from './env.ts';

const recall = (env: Env) => env.RECALL.get(env.RECALL.idFromName(RECALL_OBJECT));

export const Ops = opsEntrypoint<Env>({
  status: (env) => recall(env).opsStatus(),
  runs: {
    runOp: (env, input) => recall(env).runOp(input),
    getOpRun: (env, runId) => recall(env).getOpRun(runId),
  },
});
