/**
 * Mailsort's declared `Ops` (contracts/ops-v1, @ziyixi/ops-kit/entrypoint), which the dashboard reaches through its
 * service binding. MailsortState answers each method (ops-status.ts, op-runs.ts, ../../docs/design.md §7).
 */
import { opsEntrypoint } from '@ziyixi/ops-kit/entrypoint';
import { MAILSORT_OBJECT, type Env } from './env.ts';

const sorter = (env: Env) => env.MAILSORT.get(env.MAILSORT.idFromName(MAILSORT_OBJECT));

export const Ops = opsEntrypoint<Env>({
  status: (env) => sorter(env).opsStatus(),
  setGuard: (env, input) => sorter(env).opsSetGuard(input),
  runs: {
    runOp: (env, input) => sorter(env).opsRunOp(input),
    getOpRun: (env, runId) => sorter(env).opsGetOpRun(runId),
  },
});
