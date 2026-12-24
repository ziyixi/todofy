/**
 * Worker "memory" (../../docs/design.md): what the owner's assistants remember about the owner. MemoryState, the one
 * SQLite Durable Object, holds it and answers the API; the page reaches it behind the login (@ziyixi/worker-kit
 * owner-service), Personal MCP over a private service binding, for whichever assistant is connected.
 *
 * `Ops` is Home's view of the app: its own configuration, whether anything reads the memory and the backup, never a
 * memory, a topic or a count of them.
 */
import '@ziyixi/tracing/worker';
import { opsEntrypoint } from '@ziyixi/ops-kit/entrypoint';
import { shellAssets } from '@ziyixi/ui-shell/inject';
import { apiEntrypoint } from '@ziyixi/worker-kit/entrypoint';
import { ownerService } from '@ziyixi/worker-kit/owner-service';
import { assistantOf, calledBy, OWNER } from './caller.ts';
import { memoryState, type Env } from './env.ts';
import { appStatus } from './ops-status.ts';
import { API } from './reasons.ts';

const service = ownerService<Env>({
  ...API,
  app: 'memory',
  api: { object: (env) => ({ fetch: (request) => memoryState(env).fetch(calledBy(OWNER, request)) }) },
  pages: (env) => shellAssets(env.ASSETS, env.SHELL),
});

/** The same API for Personal MCP, which opens two methods to the assistant (../../assistant/tools.toml). */
export const MemoryUiApi = apiEntrypoint<Env>({
  ...API,
  object: (env) => ({ fetch: (request) => memoryState(env).fetch(calledBy(assistantOf(request), request)) }),
});

export const Ops = opsEntrypoint<Env>({
  status: async (env) => {
    const report = await memoryState(env).report();
    return appStatus(
      { ...report, accessProblems: service.accessProblems(env), host: env.PUBLIC_HOST ?? null },
      Date.now(),
    );
  },
});

export { MemoryState } from './state.ts';

export default { fetch: service.fetch } satisfies ExportedHandler<Env>;
