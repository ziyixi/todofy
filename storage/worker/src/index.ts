import '@ziyixi/tracing/worker';
import { apiEntrypoint } from '@ziyixi/worker-kit/entrypoint';
import { DOMAIN, STATE_NAME, type Env } from './env.ts';
import { handleRequest } from './http.ts';

export { BackupObjects } from './backup-objects.ts';
export { Ops } from './ops.ts';
export { StorageState } from './state.ts';

/** The console's API for another Worker of the account: the entry programs call (tools/programs). */
export const StorageApi = apiEntrypoint<Env>({
  domain: DOMAIN,
  object: (env) => env.STORAGE.get(env.STORAGE.idFromName(STATE_NAME)),
});

export default { fetch: handleRequest } satisfies ExportedHandler<Env>;
