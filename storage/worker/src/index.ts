import '@ziyixi/tracing/worker';
import type { Env } from './env.ts';
import { handleRequest } from './http.ts';

export { BackupObjects } from './backup-objects.ts';
export { Ops } from './ops.ts';
export { StorageState } from './state.ts';
export default { fetch: handleRequest } satisfies ExportedHandler<Env>;
