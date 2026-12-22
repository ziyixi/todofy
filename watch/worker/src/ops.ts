/**
 * Watch's declared `Ops` (contracts/ops-v1, @ziyixi/ops-kit/entrypoint), which the dashboard reaches through its
 * service binding. WatchState answers each method (ops-status.ts, op-runs.ts, ../../docs/design.md §7).
 */
import { opsEntrypoint } from '@ziyixi/ops-kit/entrypoint';
import { WATCH_OBJECT, type Env } from './env.ts';

const watch = (env: Env) => env.WATCH.get(env.WATCH.idFromName(WATCH_OBJECT));

export const Ops = opsEntrypoint<Env>({
  status: (env) => watch(env).opsStatus(),
  setGuard: (env, input) => watch(env).opsSetGuard(input),
  runs: {
    runOp: (env, input) => watch(env).opsRunOp(input),
    getOpRun: (env, runId) => watch(env).opsGetOpRun(runId),
  },
});
