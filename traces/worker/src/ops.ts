/**
 * Traces' declared `Ops` (contracts/ops-v1, @ziyixi/ops-kit/entrypoint): Home's read-only view of the store through its
 * service binding, never a public route. status() writes nothing, and there is no guard to set.
 */
import { opsEntrypoint } from '@ziyixi/ops-kit/entrypoint';
import { traces, type Env } from './env.ts';
import { ingestConfigured } from './ingest.ts';
import { appStatus } from './ops-status.ts';

export const Ops = opsEntrypoint<Env>({
  status: async (env) => appStatus({ ...(await traces(env).report()), ingest: ingestConfigured(env) }, Date.now()),
});
